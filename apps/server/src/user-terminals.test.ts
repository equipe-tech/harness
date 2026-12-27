import { expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'

import { ThreadId } from '@harness/contracts/ids'
import type { TerminalFrame } from '@harness/contracts/user-terminal'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, Stream } from 'effect'

import { shellEnvironment } from './terminal-shell.ts'
import { makeUserTerminals, terminalHistoryLimit } from './user-terminals.ts'
import type { UserTerminals } from './user-terminals.ts'

const id = ThreadId.make('terminal-thread')
const cwd = realpathSync(tmpdir())
const size = { cols: 80, rows: 24 }
const env = { PATH: process.env.PATH, SHELL: '/bin/sh', PS1: '> ', LANG: 'C' }

const thread: SavedThread = {
  cwd,
  project: cwd,
  coordinator: null,
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
  account: null,
  archivedAt: null,
  readOnly: false,
  systemPrompt: '',
}

const run = <A, E>(
  use: (terminals: UserTerminals) => Effect.Effect<A, E>,
  threadOf: Parameters<typeof makeUserTerminals>[0] = () => Effect.succeed(thread),
) =>
  makeUserTerminals(threadOf, env).pipe(
    Effect.flatMap(use),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const applied = (screen: string, frame: TerminalFrame) =>
  frame._tag === 'Snapshot' ? frame.output : screen + frame.output

const shows = (terminals: UserTerminals, terminal: string, text: string) =>
  terminals.watch({ id, terminal }).pipe(
    Stream.scan(() => '', applied),
    Stream.filter((screen) => screen.includes(text)),
    Stream.take(1),
    Stream.runDrain,
  )

const lists = (terminals: UserTerminals, matches: (statuses: ReadonlyArray<string>) => boolean) =>
  terminals.watchList(id).pipe(
    Stream.filter((list) => matches(list.map(({ status }) => status))),
    Stream.take(1),
    Stream.runDrain,
  )

const opened = (terminals: UserTerminals) =>
  Effect.gen(function* () {
    const { id: terminal } = yield* terminals.open(id)
    const target = { id, terminal }

    yield* terminals.resize(target, size)

    return target
  })

test('runs a shell in the thread directory at the reported size and replays it to a later viewer', () =>
  run((terminals) =>
    Effect.gen(function* () {
      const target = yield* opened(terminals)

      yield* terminals.write(target, 'echo "at=$PWD size=$(stty size)"\r')

      yield* shows(terminals, target.terminal, `at=${cwd} size=24 80`)

      yield* terminals.resize(target, { cols: 100, rows: 30 })

      yield* terminals.write(target, 'echo "now=$(stty size)"\r')

      yield* shows(terminals, target.terminal, 'now=30 100')

      yield* shows(terminals, target.terminal, `at=${cwd} size=24 80`)
    }),
  ))

test('removes a shell that exits cleanly and keeps a failed one until it restarts', () =>
  run((terminals) =>
    Effect.gen(function* () {
      const failed = yield* opened(terminals)
      const clean = yield* opened(terminals)

      yield* terminals.write(clean, 'exit 0\r')

      yield* lists(terminals, (statuses) => statuses.length === 1)

      yield* terminals.write(failed, 'echo before; exit 3\r')

      yield* lists(terminals, ([status]) => status === 'Exited')

      const [list] = Array.from(yield* Stream.runCollect(Stream.take(terminals.watchList(id), 1)))

      expect(list).toEqual([{ id: failed.terminal, number: 1, status: 'Exited', exitCode: 3 }])

      yield* terminals.restart(failed)

      yield* terminals.write(failed, 'echo "again=$((40 + 2))"\r')

      yield* shows(terminals, failed.terminal, 'again=42')

      const [frame] = Array.from(yield* Stream.runCollect(Stream.take(terminals.watch(failed), 1)))

      expect(frame?.output).not.toContain('before')
    }),
  ))

test('closing the threads ends their shells and the jobs that the shells started', () =>
  run((terminals) =>
    Effect.gen(function* () {
      const target = yield* opened(terminals)

      yield* terminals.write(target, 'sleep 600 & echo job=$! end\r')

      const screen = yield* terminals.watch(target).pipe(
        Stream.scan(() => '', applied),
        Stream.filter((text) => /job=\d+ end/u.test(text)),
        Stream.runHead,
      )

      const job = Number(/job=(\d+) end/u.exec(Option.getOrThrow(screen))?.[1])

      expect(process.kill(job, 0)).toBe(true)

      yield* terminals.closeThreads([id])

      expect(yield* Effect.flip(terminals.write(target, 'x'))).toMatchObject({ reason: 'NotFound' })

      yield* Effect.sync(() => process.kill(job, 0)).pipe(
        Effect.andThen(Effect.sleep('10 millis')),
        Effect.forever,
        Effect.sandbox,
        Effect.ignore,
      )
    }),
  ))

test('leaves no terminal when the thread is archived while it opens', () => {
  let reads = 0

  return run(
    (terminals) =>
      Effect.gen(function* () {
        expect(yield* Effect.flip(terminals.open(id))).toMatchObject({ reason: 'Archived' })

        const lists = yield* Stream.runCollect(Stream.take(terminals.watchList(id), 1))

        expect(Array.from(lists)).toEqual([[]])
      }),
    () =>
      Effect.suspend(() =>
        ++reads === 1
          ? Effect.succeed(thread)
          : Effect.fail(new WorkspaceError({ reason: 'Archived' })),
      ),
  )
})

test('refuses a ninth terminal and gives a closed number to the next one', () =>
  run((terminals) =>
    Effect.gen(function* () {
      const first = yield* terminals.open(id)

      yield* Effect.replicateEffect(terminals.open(id), 7)

      expect(yield* Effect.flip(terminals.open(id))).toMatchObject({ reason: 'Busy' })

      yield* terminals.close({ id, terminal: first.id })

      expect((yield* terminals.open(id)).number).toBe(1)
    }),
  ))

test('bounds the replay and starts it at a whole line', () =>
  run((terminals) =>
    Effect.gen(function* () {
      const target = yield* opened(terminals)

      yield* terminals.write(target, 'seq -f "line %07g" 60000; echo "all=$((1 + 1))"\r')

      yield* shows(terminals, target.terminal, 'all=2')

      const [frame] = Array.from(yield* Stream.runCollect(Stream.take(terminals.watch(target), 1)))

      expect(frame?.output.length).toBeLessThanOrEqual(terminalHistoryLimit)

      expect(frame?.output).toMatch(/^line \d{7}\r\n/u)
    }),
  ))

test('gives the shell a UTF-8 locale only when the server has none', () => {
  expect(shellEnvironment({}, 'darwin').LANG).toBe('en_US.UTF-8')

  expect(shellEnvironment({}, 'linux').LANG).toBe('C.UTF-8')

  expect(shellEnvironment({ LC_ALL: 'pt_BR.UTF-8' }, 'darwin')).not.toHaveProperty('LANG')
})
