import { expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'

import { ThreadId } from '@harness/contracts/ids'
import type { TerminalFrame, TerminalTarget } from '@harness/contracts/user-terminal'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, Stream } from 'effect'

import { shellEnvironment } from './terminal-shell.ts'
import { makeUserTerminals } from './user-terminals.ts'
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
  captain: null,
  sideChat: null,
  inherited: null,
  systemPrompt: '',
}

const run = <A, E>(
  use: (terminals: UserTerminals) => Effect.Effect<A, E>,
  threadOf: Parameters<typeof makeUserTerminals>[0] = () => Effect.succeed(thread),
  shell = env,
) =>
  makeUserTerminals(threadOf, shell).pipe(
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

      yield* terminals.write(target, 0, 'echo "at=$PWD size=$(stty size)"\r')

      yield* shows(terminals, target.terminal, `at=${cwd} size=24 80`)

      yield* terminals.resize(target, { cols: 100, rows: 30 })

      yield* terminals.write(target, 0, 'echo "now=$(stty size)"\r')

      yield* shows(terminals, target.terminal, 'now=30 100')

      yield* shows(terminals, target.terminal, `at=${cwd} size=24 80`)
    }),
  ))

test('removes a shell that exits cleanly and keeps a failed one until it restarts', () =>
  run((terminals) =>
    Effect.gen(function* () {
      const failed = yield* opened(terminals)
      const clean = yield* opened(terminals)

      yield* terminals.write(clean, 0, 'exit 0\r')

      yield* lists(terminals, (statuses) => statuses.length === 1)

      yield* terminals.write(failed, 0, 'echo before; exit 3\r')

      yield* lists(terminals, ([status]) => status === 'Exited')

      const [list] = Array.from(yield* Stream.runCollect(Stream.take(terminals.watchList(id), 1)))

      expect(list).toEqual([{ id: failed.terminal, number: 1, status: 'Exited', exitCode: 3 }])

      yield* terminals.restart(failed)

      yield* terminals.write(failed, 1, 'echo "again=$((40 + 2))"\r')

      yield* shows(terminals, failed.terminal, 'again=42')

      const [frame] = Array.from(yield* Stream.runCollect(Stream.take(terminals.watch(failed), 1)))

      expect(frame?.output).not.toContain('before')
    }),
  ))

const startedJob = (terminals: UserTerminals, target: TerminalTarget, command: string) =>
  Effect.gen(function* () {
    yield* terminals.write(target, 0, `${command} & echo job=$! end\r`)

    const screen = yield* terminals.watch(target).pipe(
      Stream.scan(() => '', applied),
      Stream.filter((text) => /job=\d+ end/u.test(text)),
      Stream.runHead,
    )

    const job = Number(/job=(\d+) end/u.exec(Option.getOrThrow(screen))?.[1])

    expect(process.kill(job, 0)).toBe(true)

    return job
  })

const ended = (pid: number) =>
  Effect.sync(() => process.kill(pid, 0)).pipe(
    Effect.andThen(Effect.sleep('10 millis')),
    Effect.forever,
    Effect.sandbox,
    Effect.ignore,
  )

const dash = { ...env, SHELL: '/bin/dash' }
const ignoringHangup = 'nohup sleep 600 >/dev/null 2>&1'

test('closing the threads ends their shells and the jobs that a shell leaves behind', () =>
  run(
    (terminals) =>
      Effect.gen(function* () {
        const target = yield* opened(terminals)
        const job = yield* startedJob(terminals, target, ignoringHangup)

        yield* terminals.closeThreads([id])

        expect(yield* Effect.flip(terminals.write(target, 0, 'x'))).toMatchObject({
          reason: 'NotFound',
        })

        yield* ended(job)
      }),
    undefined,
    dash,
  ))

test('ends the jobs of a shell that exits by itself before it lists the exit', () =>
  run(
    (terminals) =>
      Effect.gen(function* () {
        const target = yield* opened(terminals)
        const job = yield* startedJob(terminals, target, ignoringHangup)

        yield* terminals.write(target, 0, 'exit 3\r')

        yield* lists(terminals, ([status]) => status === 'Exited')

        yield* ended(job).pipe(Effect.timeout('500 millis'))
      }),
    undefined,
    dash,
  ))

test('stopping the server ends a running shell and its jobs', async () => {
  const job = await run(
    (terminals) =>
      Effect.flatMap(opened(terminals), (target) => startedJob(terminals, target, ignoringHangup)),
    undefined,
    dash,
  )

  await Effect.runPromise(ended(job).pipe(Effect.timeout('5 seconds')))
})

test('a thread close waits for a terminal that the user is already closing', () =>
  run(
    (terminals) =>
      Effect.gen(function* () {
        const target = yield* opened(terminals)
        const job = yield* startedJob(terminals, target, ignoringHangup)

        yield* Effect.forkChild(terminals.close(target), { startImmediately: true })

        yield* terminals.closeThreads([id])

        yield* ended(job).pipe(Effect.timeout('500 millis'))
      }),
    undefined,
    dash,
  ))

test('closes a terminal that opened after the close of its thread was prepared', () =>
  run((terminals) =>
    Effect.gen(function* () {
      const closing = terminals.closeThreads([id])
      const target = yield* opened(terminals)

      yield* closing

      expect(yield* Effect.flip(terminals.write(target, 0, 'x'))).toMatchObject({
        reason: 'NotFound',
      })
    }),
  ))

test('replaces the screen of an open viewer on restart and refuses input for the earlier shell', () =>
  run((terminals) =>
    Effect.gen(function* () {
      const target = yield* opened(terminals)

      yield* terminals.write(target, 0, 'echo before; exit 3\r')

      yield* lists(terminals, ([status]) => status === 'Exited')

      const frames = yield* Stream.toPull(terminals.watch(target))

      expect((yield* frames)[0]).toMatchObject({ _tag: 'Snapshot', run: 0 })

      expect(yield* Effect.flip(terminals.write(target, 0, 'x'))).toMatchObject({
        reason: 'InvalidInput',
      })

      yield* terminals.restart(target)

      const replaced = (yield* frames)[0]

      expect(replaced).toMatchObject({ _tag: 'Snapshot', run: 1 })

      expect(replaced.output).not.toContain('before')

      expect(yield* Effect.flip(terminals.write(target, 0, 'secret'))).toMatchObject({
        reason: 'InvalidInput',
      })
    }).pipe(Effect.scoped),
  ))

test('gives two windows the same first terminal', () =>
  run((terminals) =>
    Effect.gen(function* () {
      const first = yield* terminals.open(id, true)

      expect(yield* terminals.open(id, true)).toEqual(first)

      expect((yield* terminals.open(id)).number).toBe(2)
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

      yield* terminals.write(target, 0, 'seq -f "line %07g" 60000; echo "all=$((1 + 1))"\r')

      yield* shows(terminals, target.terminal, 'all=2')

      const [frame] = Array.from(yield* Stream.runCollect(Stream.take(terminals.watch(target), 1)))

      expect(frame?.output.length).toBeLessThanOrEqual(256_000)

      expect(frame?.output).toMatch(/^line \d{7}\r\n/u)
    }),
  ))

test('gives the shell a UTF-8 locale only when the server has none', () => {
  expect(shellEnvironment({}, 'darwin').LANG).toBe('en_US.UTF-8')

  expect(shellEnvironment({}, 'linux').LANG).toBe('C.UTF-8')

  expect(shellEnvironment({ LC_ALL: 'pt_BR.UTF-8' }, 'darwin')).not.toHaveProperty('LANG')
})
