import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolFailure, ToolRegistry } from '@harness/agent-loop/tool-registry'
import { BackgroundCommand } from '@harness/contracts/background-command'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Clock, Deferred, Effect, Fiber, FileSystem, Layer, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { makeBackgroundCommands } from './background-commands.ts'
import { appendBackgroundLog } from './command-output.ts'
import type { ThreadSessions } from './command-session.ts'
import { CommandSessions } from './command-sessions.ts'
import { makeCommandTools } from './command-tools.ts'

const threadId = ThreadId.make('background')
const other = ThreadId.make('other')

const context = {
  threadId,
  runId: RunId.make('run'),
  toolCallId: ToolCallId.make('start'),
  workingDirectory: process.cwd(),
}

const commands = (release?: () => void) =>
  CommandSessions.layerWithEnvironment(
    { ...process.env, SHELL: '/unsupported' },
    release && (() => Effect.succeed(release)),
  ).pipe(Layer.provide(BunServices.layer))

const run = <A, E>(effect: Effect.Effect<A, E, CommandSessions>, release?: () => void) =>
  Effect.runPromise(effect.pipe(Effect.provide(commands(release)), Effect.timeout('30 seconds')))

const record = () => Effect.void
const blocked = { command: 'exec tail -f /dev/null', completion: 'resume' } as const

const observe = (
  sessions: typeof CommandSessions.Service,
  id: number,
  matches: (command: BackgroundCommand) => boolean,
) =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<BackgroundCommand>()

    const check = (command: BackgroundCommand | undefined) => {
      if (command && matches(command)) {
        Deferred.doneUnsafe(ready, Effect.succeed(command))
      }
    }

    const unsubscribe = sessions.background.subscribe((thread, changed, command) => {
      if (thread === threadId && changed === id) {
        check(command)
      }
    })

    check(sessions.background.list(threadId).find((entry) => entry.id === id))

    return yield* Deferred.await(ready).pipe(Effect.ensuring(Effect.sync(unsubscribe)))
  })

const finished = (sessions: typeof CommandSessions.Service, id: number) =>
  observe(sessions, id, (command) => command.finishedAt !== undefined)

test('records the launch and acknowledges resume only when the output tool reads the finished log', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const { background } = sessions
      const store = yield* ThreadStore
      const fs = yield* FileSystem.FileSystem
      const working = { ...context, workingDirectory: yield* fs.makeTempDirectoryScoped() }

      const tool = (yield* makeCommandTools).find(
        ({ definition }) => definition.name === 'background_command',
      )

      if (!tool) {
        throw new Error('Missing background_command')
      }

      const call = (input: Schema.Json) =>
        tool.prepare(input).pipe(Effect.flatMap((invoke) => invoke.run(working)))

      const command = String.raw`mkfifo gate && exec 3<>gate; printf ready; read line <&3; printf "\nworking"; read line <&3; printf "\ndone\n"`
      const started = yield* call({ action: 'start', command, name: 'build', completion: 'resume' })
      const { id, startedAt } = Schema.decodeUnknownSync(BackgroundCommand)(started)

      expect(yield* store.read(threadId)).toMatchObject([
        {
          _tag: 'CommandSessionOpened',
          runId: context.runId,
          sessionId: id,
          background: { id, command, name: 'build', completion: 'resume', status: 'running' },
        },
      ])

      yield* observe(sessions, id, (entry) => entry.lastLine === 'ready')

      const advance = sessions.exec({ cmd: 'printf "go\\n" > gate' }, working)

      const changed = yield* Effect.forkChild(
        observe(sessions, id, (entry) => entry.lastLine === 'working'),
        { startImmediately: true },
      )

      yield* advance

      yield* Fiber.join(changed)

      const output = call({ action: 'output', id })

      expect(yield* output).toMatchObject({ status: 'running', output: 'ready\nworking' })
      expect(background.pending(threadId, id)).toBe(false)

      yield* advance

      const completed = yield* finished(sessions, id)

      expect(completed).toMatchObject({
        status: 'completed',
        exitCode: 0,
        lastLine: 'done',
      })

      background.dismiss(threadId, id, startedAt)

      expect(background.list(threadId, 'Web')).toEqual([])
      expect(yield* call({ action: 'list' })).toEqual([completed])

      expect(background.log(threadId, id)).toEqual({
        output: 'ready\nworking\ndone\n',
        truncated: false,
      })

      expect(background.pending(threadId, id)).toBe(true)

      expect(yield* output).toMatchObject({
        id,
        status: 'completed',
        output: 'ready\nworking\ndone\n',
        truncated: false,
      })

      expect(background.pending(threadId, id)).toBe(false)
      expect(yield* output).toMatchObject({ output: 'ready\nworking\ndone\n' })

      const second = Schema.decodeUnknownSync(BackgroundCommand)(
        yield* call({ action: 'start', command: blocked.command }),
      )

      expect(second.completion).toBe('notify')
      expect(yield* call({ action: 'stop', id: second.id })).toMatchObject({ status: 'stopping' })

      expect((yield* Effect.flip(call({ action: 'start', command, timeout: 0 })))._tag).toBe(
        'ToolFailure',
      )

      expect(
        (yield* Effect.flip(tool.prepare({ action: 'start', command: 'x'.repeat(8193) })))._tag,
      ).toBe('ToolFailure')

      expect(
        (yield* Effect.flip(tool.prepare({ action: 'start', command, name: 'x'.repeat(121) })))
          ._tag,
      ).toBe('ToolFailure')
    }).pipe(Effect.scoped, Effect.provide([ThreadStore.sqlite(':memory:'), BunServices.layer])),
  ))

test('publishes a fast exit and its output only after recording the opening', () => {
  const released = Deferred.makeUnsafe<void>()

  return run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const { background } = sessions
      const persist = yield* Deferred.make<void>()
      const changes: Array<readonly [ThreadId, number]> = []
      const unsubscribe = background.subscribe((thread, id) => changes.push([thread, id]))

      const starting = yield* Effect.forkChild(
        sessions.startBackground(
          { command: 'read line && exit 1; printf done >&2; exit 23', completion: 'resume' },
          context,
          () => Deferred.await(persist),
        ),
      )

      yield* Deferred.await(released)

      expect(background.list(threadId)).toEqual([])
      expect(changes).toEqual([])
      expect(yield* sessions.sessionIds(threadId)).toEqual(new Set())

      yield* Deferred.succeed(persist, undefined)

      const command = yield* Fiber.join(starting)
      const { id } = command

      expect(command).toMatchObject({ status: 'error', exitCode: 23, lastLine: 'done' })
      expect(changes).toEqual([[threadId, id]])
      expect(yield* sessions.sessionIds(threadId)).toEqual(new Set([id]))
      expect(background.log(threadId, id)).toEqual({ output: 'done', truncated: false })
      expect(background.pending(threadId, id)).toBe(true)

      background.acknowledge(other, id)

      expect(background.pending(threadId, id)).toBe(true)

      unsubscribe()

      yield* sessions.closeThread(threadId)

      expect(background.log(threadId, id)).toBeUndefined()
      expect(background.pending(threadId, id)).toBe(false)
    }),
    () => Deferred.doneUnsafe(released, Effect.void),
  )
})

test('interrupting or failing the opening write releases the unpublished process and checkout', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const writing = yield* Deferred.make<void>()
      const changes: Array<number> = []

      sessions.background.subscribe((_, id) => changes.push(id))

      const starting = yield* Effect.forkChild(
        sessions.startBackground(blocked, context, () =>
          Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      )

      yield* Deferred.await(writing)

      expect(yield* sessions.withIdleCheckout(context.workingDirectory, Effect.void)).toEqual(
        Option.none(),
      )

      yield* Fiber.interrupt(starting)

      const failed = yield* Effect.flip(
        sessions.startBackground(blocked, context, () =>
          Effect.fail(new ToolFailure({ message: 'write' })),
        ),
      )

      expect(failed._tag).toBe('ToolFailure')

      expect(
        yield* sessions.withIdleCheckout(context.workingDirectory, Effect.succeed('idle')),
      ).toEqual(Option.some('idle'))

      expect(changes).toEqual([])
      expect(sessions.background.list(threadId)).toEqual([])
    }),
  ))

test('closing a thread during the opening write cannot publish into its replacement', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const writing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const changes: Array<number> = []

      sessions.background.subscribe((_, id) => changes.push(id))

      const starting = yield* Effect.forkChild(
        sessions.startBackground(blocked, context, () =>
          Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
      )

      yield* Deferred.await(writing)

      yield* sessions.closeThread(threadId)

      const next = yield* sessions.startBackground(blocked, context, record)

      yield* Deferred.succeed(release, undefined)

      expect((yield* Effect.flip(Fiber.join(starting)))._tag).toBe('ToolFailure')
      expect(changes).toEqual([next.id])
      expect(yield* sessions.sessionIds(threadId)).toEqual(new Set([next.id]))
    }),
  ))

test('holds eight active slots per thread and publishes stopping before the actual exit', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const { background } = sessions
      const start = sessions.startBackground(blocked, context, record)
      const { id } = yield* start

      yield* Effect.repeat(start, { times: 6 })

      expect((yield* Effect.flip(start))._tag).toBe('ToolFailure')
      expect(background.stop(other, id)).toBeUndefined()
      expect(background.log(other, id)).toBeUndefined()

      expect(
        (yield* Effect.flip(sessions.write({ session_id: id, chars: '\u0003' }, context)))._tag,
      ).toBe('ToolFailure')

      const another = yield* sessions.startBackground(
        blocked,
        { ...context, threadId: other },
        record,
      )

      const states: Array<string> = []

      background.subscribe((thread, changed, command) => {
        if (thread === threadId && changed === id) {
          states.push(command?.status ?? 'closed')
        }
      })

      expect(background.stop(threadId, id)?.status).toBe('stopping')
      expect(background.stop(threadId, id)?.finishedAt).toBeUndefined()
      expect(yield* finished(sessions, id)).toMatchObject({ status: 'stopped', exitCode: 137 })
      expect(states).toEqual(['stopping', 'stopped'])
      expect(background.pending(threadId, id)).toBe(false)

      yield* start

      const held = yield* sessions.sessionIds(threadId)
      const closed: Array<number> = []

      const unsubscribe = background.subscribe((thread, changed, command) => {
        if (thread === threadId && command === undefined) {
          closed.push(changed)
        }
      })

      yield* sessions.closeThread(threadId)

      yield* sessions.closeThread(threadId)

      unsubscribe()

      expect(states).toEqual(['stopping', 'stopped', 'closed'])
      expect(held).toEqual(new Set(closed))
      expect(closed).toHaveLength(9)
      expect(background.list(threadId)).toEqual([])
      expect(yield* sessions.sessionIds(threadId)).toEqual(new Set())
      expect(background.list(other)).toEqual([another])
    }),
  ))

test('dismissal stops only the matching command and hides it from the web only after exit', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const { background } = sessions
      const job = yield* sessions.startBackground(blocked, context, record)
      const { id, startedAt } = job

      expect(background.dismiss(other, id, startedAt)).toBe(false)
      expect(background.dismiss(threadId, id, startedAt + 1)).toBe(false)
      expect(background.list(threadId, 'Web')).toEqual([job])

      background.dismiss(threadId, id, startedAt)

      expect(background.list(threadId, 'Web')).toMatchObject([{ id, status: 'stopping' }])
      expect(yield* finished(sessions, id)).toMatchObject({ status: 'stopped', exitCode: 137 })
      expect(background.list(threadId, 'Web')).toEqual([])
      expect(background.list(threadId)).toMatchObject([{ id, status: 'stopped' }])
    }),
  ))

test.each([
  { reason: 'user stop', timeout: undefined, status: 'stopped', pending: false },
  { reason: 'timeout', timeout: 0.5, status: 'error', pending: true },
])(
  'keeps a $reason classified as $status when output collection fails',
  ({ timeout, status, pending }) => {
    const id = 1
    const sessions: ThreadSessions = new Map()
    const clock = Effect.runSync(Clock.Clock)
    const { background, create } = makeBackgroundCommands(new Map([[threadId, sessions]]), clock)
    const output = Result.getOrThrow(create(threadId, id, blocked, sessions))
    const result = Result.fail(new ToolFailure({ message: 'read failure' }))

    output.stop(
      {
        pid: 1,
        hasExited: () => false,
        kill: () => undefined,
        exited: Promise.resolve({ _tag: 'Signal', signal: 9 }),
        resourceUsage: () => undefined,
        write: () => undefined,
      },
      timeout,
    )

    sessions.set(id, {
      id,
      output,
      ended: Deferred.makeUnsafe(),
      state: { _tag: 'Exited', result },
    })

    output.finish(result)

    output.publish()

    expect(background.list(threadId)).toMatchObject([{ status, diagnostic: 'read failure' }])
    expect(background.pending(threadId, id)).toBe(pending)
  },
)

test('a fractional timeout releases the checkout on exit and retains a resumable error', async () => {
  let releases = 0

  await run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const { id } = yield* sessions.startBackground({ ...blocked, timeout: 0.5 }, context, record)
      const checkout = sessions.withIdleCheckout(context.workingDirectory, Effect.succeed('idle'))

      yield* TestClock.adjust(499)

      expect(sessions.background.list(threadId)).toMatchObject([{ status: 'running' }])
      expect(yield* checkout).toEqual(Option.none())
      expect(releases).toBe(0)

      yield* TestClock.adjust(1)

      const result = yield* finished(sessions, id)

      expect(result).toMatchObject({
        status: 'error',
        diagnostic: expect.stringContaining('0.5'),
        exitCode: 137,
      })

      expect(yield* checkout).toEqual(Option.some('idle'))
      expect(releases).toBe(1)
      expect(sessions.background.list(threadId)).toEqual([result])
      expect(sessions.background.pending(threadId, id)).toBe(true)
    }).pipe(Effect.provide(TestClock.layer())),
    () => {
      releases += 1
    },
  )

  expect(releases).toBe(1)
})

test('keeps twenty finished snapshots and identifies expired logs only in their own thread', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const { background } = sessions
      const store = yield* ThreadStore
      const tools = ToolRegistry.make(yield* makeCommandTools)
      const tool = Option.getOrThrow(tools.get('background_command'))
      const detach = background.trackExits(() => undefined)
      const live = yield* sessions.startBackground(blocked, context, record)

      const start = sessions.startBackground(
        { command: 'printf ok', completion: 'resume' },
        context,
        record,
      )

      const first = yield* start

      yield* finished(sessions, first.id)

      const retained = yield* Effect.forEach(Array.from({ length: 20 }), () =>
        start.pipe(Effect.flatMap(({ id }) => finished(sessions, id))),
      )

      expect(background.log(threadId, first.id)).toBeUndefined()

      const output = yield* tool.prepare({ action: 'output', id: first.id })
      const expired = `The log for background command ID ${first.id} has expired.`

      expect((yield* Effect.flip(output.run(context))).message).toBe(expired)
      expect(background.pending(threadId, first.id)).toBe(true)

      const exit = {
        _tag: 'CommandSessionClosed',
        sessionId: first.id,
        runId: context.runId,
        reason: 'Exited',
      } as const

      yield* store.append(threadId, {
        ...exit,
        background: {
          name: first.name,
          completion: 'resume',
          status: 'completed',
          finishedAt: 1,
          exitCode: 0,
        },
      })

      background.delivered(threadId, [first.id])

      detach()

      expect((yield* Effect.flip(output.run(context))).message).toBe(expired)

      yield* store.append(other, exit)

      expect((yield* Effect.flip(output.run({ ...context, threadId: other }))).message).toBe(
        `Unknown background command ID ${first.id}.`,
      )

      expect(yield* sessions.sessionIds(threadId)).toEqual(
        new Set([live.id, ...retained.map(({ id }) => id)]),
      )

      expect(background.list(threadId)).toContainEqual(live)
    }).pipe(Effect.provide(ThreadStore.sqlite(':memory:'))),
  ))

test('does not expose shell text in generated names or split Unicode in live line previews', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const prefix = 'a'.repeat(111)
      const suffix = 'z'.repeat(299)
      const command = `printf '${prefix}📘${suffix}'`
      const { id } = yield* sessions.startBackground({ command }, context, record)
      const result = yield* finished(sessions, id)

      expect(result.name).toBe('Background command')
      expect(result.lastLine).toBe(suffix)

      expect(sessions.background.log(threadId, id)).toEqual({
        output: `${prefix}📘${suffix}`,
        truncated: false,
      })
    }),
  ))

test('keeps a bounded UTF-8 tail across appends, including blank and incomplete lines', () => {
  const empty = { output: '', truncated: false }
  const bytes = appendBackgroundLog(empty, '📘' + 'b'.repeat(51_197))

  expect(bytes).toEqual({ truncated: true, output: 'b'.repeat(51_197) })
  expect(appendBackgroundLog(bytes, 'z').truncated).toBe(true)

  const full = appendBackgroundLog(empty, '\n' + 'a\n'.repeat(1999))

  expect(full.truncated).toBe(false)

  expect(appendBackgroundLog(full, 'end')).toEqual({
    output: 'a\n'.repeat(1999) + 'end',
    truncated: true,
  })
})
