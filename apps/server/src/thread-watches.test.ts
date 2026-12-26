import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { savedWaits } from '@harness/agent-loop/background-waits'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { residentDatabaseWorkers, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { WatchReport } from '@harness/contracts/thread-watch'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Clock, Deferred, Effect, Exit, Option, Queue, Scope, Stream } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import {
  exec,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { backgroundWatch, deleteBackgroundCommand } from './background-watch.ts'
import { makeCheckoutRecovery } from './checkout-recovery.ts'
import type { RemoteCommand } from './remote-commands.ts'
import {
  failure,
  pollUntil,
  reply,
  run,
  serve,
  startedInput,
  threadProject,
} from './scenario.test-utils.ts'
import { savedEvents, storedThread } from './thread-attempt.ts'
import { makeThreadWatches, verifyCheckout } from './thread-watches.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const startWatch = (command: string) => () =>
  Stream.make<ReadonlyArray<ProviderEvent>>(
    exec(
      'start',
      `text(await tools.watch({ action: "start", kind: "check", name: "Release", command: ${JSON.stringify(command)}, timeout: 600 }))`,
    ),
    responseEnded('ToolUse'),
  )

const readOutput = ({ messages }: ModelRequest) => {
  const note = messages.findLast((message) => message._tag === 'RunNote')
  const id = note?._tag === 'RunNote' ? /#(\d+) "Release"/u.exec(note.text)?.[1] : undefined

  return Stream.make<ReadonlyArray<ProviderEvent>>(
    exec('output', `text(JSON.stringify(await tools.watch({ action: "output", id: ${id} })))`),
    responseEnded('ToolUse'),
  )
}

const ended = (events: ReadonlyArray<ThreadEvent>) =>
  events.filter((event) => event._tag === 'RunEnded').length

const statusOf = (
  database: string,
  id: ThreadId,
  { authority }: Effect.Success<ReturnType<typeof serve>>,
) =>
  Effect.flatMap(WorkspaceReader, (reader) => reader.GetThread({ id })).pipe(
    Effect.provide(localWorkspace(database, authority)),
  )

test('a watch holds the thread, survives a restart and continues the agent once', () =>
  run(
    Effect.gen(function* () {
      const { database, id, cwd } = yield* threadProject

      const provider = scriptedProvider([
        startWatch('cat release.txt'),
        reply('Waiting.'),
        readOutput,
        reply('Released.'),
      ])

      const scope = yield* Scope.make()
      const first = yield* serve(database, provider).pipe(Scope.provide(scope))

      yield* first.submit({ id, inputId: InputId.make('start'), text: 'Release.' })

      yield* pollUntil(savedEvents(database, id), (events) => ended(events) === 1)

      expect(yield* statusOf(database, id, first)).toMatchObject({
        status: 'Running',
        waitingFor: ['Release'],
        alert: null,
      })

      yield* Scope.close(scope, Exit.void)

      yield* Effect.promise(() => Bun.write(join(cwd, 'release.txt'), 'version 7'))

      const second = yield* serve(database, provider)
      const events = yield* pollUntil(savedEvents(database, id), (saved) => ended(saved) === 2)

      const notes = provider
        .requestAt(2)
        .messages.flatMap((message) => (message._tag === 'RunNote' ? [message.text] : []))

      expect(notes.join('\n')).toContain('"Release": its check succeeded (exit 0).')
      expect(notes.join('\n')).not.toContain('version 7')

      expect(provider.requestAt(3).messages.at(-1)).toMatchObject({
        _tag: 'ToolResult',
        outcome: { content: expect.stringContaining('"output":"version 7"') },
      })

      expect(events.filter((event) => event._tag === 'CommandSessionClosed')).toMatchObject([
        { background: { name: 'Release', status: 'completed' } },
      ])

      expect(yield* statusOf(database, id, second)).toMatchObject({ status: 'Done' })
      expect(provider.requests).toHaveLength(4)
    }),
  ))

test('cancelling a watch from the browser settles the thread without continuing the agent', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const provider = scriptedProvider([startWatch('exit 1'), reply('Waiting.')])
      const server = yield* serve(database, provider)

      yield* server.submit({ id, inputId: InputId.make('start'), text: 'Release.' })

      yield* pollUntil(savedEvents(database, id), (events) => ended(events) === 1)

      const [commands] = yield* backgroundWatch(server.background, server.watches)
        .WatchBackgroundCommands({ id })
        .pipe(Stream.take(1), Stream.runCollect)

      const [watch] = commands ?? []

      expect(watch).toMatchObject({ name: 'Release', status: 'running', watch: true })

      const stale = yield* Effect.result(
        deleteBackgroundCommand(
          server.background,
          { id, commandId: watch?.id ?? 0, startedAt: 1 },
          server.watches,
        ),
      )

      expect(failure(stale)).toMatchObject({ reason: 'NotFound' })
      expect(server.watches?.list(id)).toHaveLength(1)

      const target = { id, commandId: watch?.id ?? 0, startedAt: watch?.startedAt ?? 0 }

      yield* deleteBackgroundCommand(server.background, target, server.watches)

      expect(yield* statusOf(database, id, server)).toMatchObject({ status: 'Done' })
      expect(server.watches?.list(id)).toEqual([])
      expect(provider.requests).toHaveLength(2)
    }),
  ))

test('cancelling the run that started a watch removes it before its next check', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const provider = scriptedProvider([startWatch('exit 1'), () => Stream.never])
      const server = yield* serve(database, provider)

      yield* server.submit({ id, inputId: InputId.make('start'), text: 'Release.' })

      const [accepted] = yield* pollUntil(
        Effect.map(savedEvents(database, id), (events) =>
          events.filter((event) => event._tag === 'InputAccepted'),
        ),
        () => server.watches?.list(id).length === 1,
      )

      yield* server.cancel(id, accepted?.runId ?? RunId.make('missing'))

      yield* pollUntil(
        Effect.sync(() => server.watches?.list(id)),
        (watches) => watches?.length === 0,
      ).pipe(Effect.timeout('5 seconds'))

      expect(yield* statusOf(database, id, server)).toMatchObject({ status: 'Idle' })
    }),
  ))

test('a check never asks for a pull request reread, even when its command names a push', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      const provider = scriptedProvider([
        startWatch(': git push'),
        reply('Waiting.'),
        reply('Released.'),
      ])

      const server = yield* serve(database, provider)
      const heard: Array<RemoteCommand> = []

      server.remoteCommands.subscribe((command) => heard.push(command))

      yield* server.submit({ id, inputId: InputId.make('start'), text: 'Release.' })

      yield* pollUntil(savedEvents(database, id), (events) => ended(events) === 2)

      expect(heard).toEqual([])
    }),
  ))

test('rejects a check with invalid syntax without saving a watch', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const provider = scriptedProvider([startWatch('if then'), reply('Fixed.')])
      const server = yield* serve(database, provider)

      yield* server.submit({ id, inputId: InputId.make('start'), text: 'Release.' })

      yield* pollUntil(savedEvents(database, id), (events) => ended(events) === 1)

      expect(JSON.stringify(provider.requestAt(1).messages)).toContain('Invalid check command')
      expect(yield* statusOf(database, id, server)).toMatchObject({ status: 'Done' })
    }),
  ))

const seedRun = Effect.gen(function* () {
  const project = yield* threadProject
  const runId = RunId.make('origin')

  yield* Effect.flatMap(ThreadStore, (store) =>
    store.appendBatch(project.id, startedInput(InputId.make('first'), runId)),
  ).pipe(Effect.provide(ThreadStore.sqlite(project.database)))

  const start = (watches: Effect.Success<ReturnType<typeof makeThreadWatches>>, command: string) =>
    watches.service.start(
      { action: 'start', kind: 'check', name: 'Release', command, timeout: 600 },
      {
        threadId: project.id,
        runId,
        toolCallId: ToolCallId.make('call'),
        workingDirectory: project.cwd,
      },
    )

  return { ...project, runId, start }
})

test('cancelling a watch interrupts the check that is running', () =>
  run(
    Effect.gen(function* () {
      const { database, id, start } = yield* seedRun
      const started = yield* Deferred.make<void>()
      const settled: Array<ThreadId> = []
      let released = 0

      const watches = yield* makeThreadWatches(
        database,
        (_, __, options) =>
          options?.syntaxOnly
            ? Effect.succeed({ exitCode: 0, output: '' })
            : Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(Effect.sync(() => released++)),
              ),
        {
          settled: (thread) => settled.push(thread),
          changed: () => undefined,
          verify: () => Effect.void,
        },
      )

      const watch = yield* start(watches, 'true')

      yield* Deferred.await(started)

      expect(yield* watches.service.cancel(id, watch.id)).toBe(true)
      expect(released).toBe(1)
      expect(settled).toEqual([])
    }),
  ))

test('resuming the saved watches prepares a database that has no background waits', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      const watches = yield* makeThreadWatches(database, () => Effect.never, {
        settled: () => undefined,
        changed: () => undefined,
        verify: () => Effect.void,
      })

      yield* watches.resume.pipe(Effect.timeout('2 seconds'))

      expect(watches.list(id)).toEqual([])
    }),
  ))

test('a check that is not successful yet keeps other resident histories', () =>
  run(
    Effect.gen(function* () {
      const { database, id, start } = yield* seedRun

      yield* Effect.gen(function* () {
        const store = yield* ThreadStore
        const checked = yield* Queue.unbounded<number>()

        const watches = yield* makeThreadWatches(
          database,
          (_, __, options) =>
            options?.syntaxOnly
              ? Effect.succeed({ exitCode: 0, output: '' })
              : Effect.as(Queue.offer(checked, 1), { exitCode: 1, output: '' }),
          { settled: () => undefined, changed: () => undefined, verify: () => Effect.void },
        )

        yield* start(watches, 'true')

        yield* Queue.take(checked)

        yield* store.readForRun(id)

        yield* TestClock.adjust('1 minute')

        yield* Queue.take(checked)

        const events = yield* store
          .readForRun(id)
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, () =>
              Effect.die('Expected a resident read'),
            ),
          )

        expect(events).toMatchObject([{ _tag: 'InputQueued' }, { _tag: 'InputAccepted' }])
      }).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.provide(residentDatabaseWorkers(database)),
      )
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('never runs a check in a directory that replaced the saved checkout', () =>
  run(
    Effect.gen(function* () {
      const { database, id, cwd, fs, start } = yield* seedRun
      const sessions = yield* CommandSessions

      const watches = yield* makeThreadWatches(database, sessions.check, {
        settled: () => undefined,
        changed: () => undefined,
        verify: () => Effect.fail(new WorkspaceError({ reason: 'WorktreeConflict' })),
      })

      const watch = yield* start(watches, 'touch checked')

      const last = yield* pollUntil(
        watches.service.output(id, watch.id),
        (check) => check?.output !== '',
      ).pipe(Effect.timeout('5 seconds'))

      expect(last).toEqual({
        state: 'active',
        output: 'The saved checkout cannot be used (WorktreeConflict).',
      })

      expect(yield* fs.exists(join(cwd, 'checked'))).toBe(false)
    }).pipe(Effect.provide(CommandSessions.layer)),
  ))

test('refuses the saved checkout after another directory takes its place', () =>
  run(
    Effect.gen(function* () {
      const { database, id, cwd, fs, directory } = yield* threadProject

      yield* Effect.gen(function* () {
        const recovery = yield* makeCheckoutRecovery(yield* ThreadCatalog, fs, () => directory)
        const thread = Option.getOrThrow(yield* storedThread(database, id))

        yield* recovery.ensure({ ...thread, id })

        yield* verifyCheckout(database, recovery, id)

        yield* fs.rename(cwd, join(directory, 'moved'))

        yield* fs.makeDirectory(cwd)

        const replaced = yield* Effect.result(verifyCheckout(database, recovery, id))

        expect(failure(replaced)).toMatchObject({ reason: 'WorktreeConflict' })
      }).pipe(Effect.provide(threadCatalogLayer(database)))
    }),
  ))

const outcomes = [
  { name: 'exit 100 ends at once', results: [1, 100], result: 'failed', checks: [0, 60] },
  {
    name: 'the timeout ends after a last check',
    results: [1],
    result: 'timedOut',
    checks: [0, 60, 120, 150],
  },
  {
    name: 'a success in the last check at the timeout counts',
    results: [1, 1, 1, 0],
    result: 'met',
    checks: [0, 60, 120, 150],
  },
  {
    name: 'five broken checks in a row back off and end',
    results: ['missing', 127, 126, 'missing', 'missing'],
    timeout: 7200,
    result: 'broken',
    checks: [0, 120, 360, 840, 1800],
  },
  {
    name: 'a healthy check resets the broken count',
    results: ['missing', 'missing', 1, 0],
    timeout: 7200,
    result: 'met',
    checks: [0, 120, 360, 420],
  },
] satisfies ReadonlyArray<{
  readonly name: string
  readonly results: ReadonlyArray<number | 'missing'>
  readonly timeout?: number
  readonly result: WatchReport['result']
  readonly checks: ReadonlyArray<number>
}>

for (const { name, results, result, checks, timeout = 150 } of outcomes) {
  test(`watch outcome: ${name}`, () =>
    run(
      Effect.gen(function* () {
        const { database, id, cwd } = yield* threadProject
        const runId = RunId.make('origin')

        yield* Effect.flatMap(ThreadStore, (store) =>
          store.appendBatch(id, startedInput(InputId.make('first'), runId)),
        ).pipe(Effect.provide(ThreadStore.sqlite(database)))

        const checked = yield* Queue.unbounded<number>()
        const settled = yield* Deferred.make<ThreadId>()
        let count = 0

        const check: CommandSessions['Service']['check'] = (_, __, options) =>
          Effect.gen(function* () {
            if (options?.syntaxOnly) {
              return { exitCode: 0, output: '' }
            }

            const exitCode = results[Math.min(count++, results.length - 1)] ?? 1

            yield* Queue.offer(checked, (yield* Clock.currentTimeMillis) / 1000)

            return typeof exitCode === 'number'
              ? { exitCode, output: '' }
              : yield* new ToolFailure({ message: 'Working directory not found' })
          })

        const watches = yield* makeThreadWatches(database, check, {
          settled: (thread) => Deferred.doneUnsafe(settled, Effect.succeed(thread)),
          changed: () => undefined,
          verify: () => Effect.void,
        })

        yield* watches.service.start(
          { action: 'start', kind: 'check', name: 'Release', command: 'true', timeout },
          { threadId: id, runId, toolCallId: ToolCallId.make('call'), workingDirectory: cwd },
        )

        for (const [index, at] of checks.entries()) {
          expect(yield* Queue.take(checked)).toBe(at)

          yield* TestClock.adjust(((checks[index + 1] ?? at) - at) * 1000)
        }

        expect(yield* Deferred.await(settled)).toBe(id)

        expect(watches.list(id)).toEqual([])

        const [saved] = yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
          savedWaits(sql).read(id),
        ).pipe(Effect.provide(threadDatabaseReader(database)))

        expect(saved?.watch?.outcome?.result).toBe(result)
      }).pipe(Effect.provide(TestClock.layer())),
    ))
}
