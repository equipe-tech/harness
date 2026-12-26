import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ModelProvider } from '@harness/agent-loop/model-provider'
import { threadDatabaseWorkers, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Stream } from 'effect'
import type { Scope } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  assistantText,
  exec,
  responseEnded,
  scriptedProvider,
  stop,
  toolCall,
} from '../../agent-loop/src/agent-loop.fixture.ts'
import { delayedReply } from '../../agent-loop/src/database-reply.fixture.ts'
import { RunObserver } from './run-observation.ts'
import { makeThreadRuntime, workToolServices } from './thread-runtime.ts'

const configuration = {
  model: 'stub',
  thinking: 'low',
  speed: 'standard',
  systemPrompt: 'Answer.',
} as const

const ended = { _tag: 'RunEnded', runId: RunId.make('run') } as const

const environment = Effect.fnUntraced(function* (reply?: Effect.Success<typeof delayedReply>) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const filename = join(directory, 'threads.sqlite')
  const workers = yield* Layer.build(threadDatabaseWorkers(filename, reply?.start))

  const tools = yield* Layer.build(workToolServices(filename)).pipe(Effect.provideContext(workers))
  const build = yield* makeThreadRuntime(filename).pipe(Effect.provideContext(workers))

  const start = (
    observe: RunObserver['Service'],
    provider: Layer.Layer<ModelProvider> = scriptedProvider([]).layer,
  ) =>
    Effect.gen(function* () {
      const services = Context.mergeAll(workers, tools, yield* Layer.build(provider))

      return yield* build(directory, configuration).pipe(
        Effect.provideContext(Context.add(services, RunObserver, observe)),
      )
    })

  return { directory, filename, start, workers }
})

const run = <E>(scenario: Effect.Effect<void, E, FileSystem.FileSystem | Scope.Scope>) =>
  scenario.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('a run that cannot open the event store leaves the environment ready for the next run', () =>
  run(
    Effect.gen(function* () {
      const { filename, start, workers } = yield* environment()

      const execute = (statement: string) =>
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)).pipe(
          Effect.provide(threadDatabaseWriter(filename)),
          Effect.provideContext(workers),
        )

      yield* execute('CREATE VIEW thread_events AS SELECT 1 AS thread_id')

      expect(yield* Effect.flip(Effect.scoped(start(() => undefined)))).toMatchObject({
        _tag: 'ThreadStoreError',
        operation: 'open',
      })

      yield* execute('DROP VIEW thread_events')

      const store = Context.get(yield* start(() => undefined), ThreadStore)
      const id = ThreadId.make('recovered')

      yield* store.append(id, ended)

      expect(yield* store.read(id)).toMatchObject([{ sequence: 1, _tag: 'RunEnded' }])
    }),
  ))

test('a later run answers through its own provider and reports only to its own observer', () =>
  run(
    Effect.gen(function* () {
      const { start } = yield* environment()

      const answer = (name: string) =>
        Effect.gen(function* () {
          const id = ThreadId.make(name)
          const threads = new Set<string>()
          const texts: Array<string> = []

          const provider = scriptedProvider([
            () => Stream.make(assistantText(`from ${name}`), responseEnded()),
          ])

          const context = yield* start((output) => {
            threads.add(output.threadId)

            if (output._tag === 'EventAppended' && output.event._tag === 'ItemCompleted') {
              texts.push(JSON.stringify(output.event.item))
            }
          }, provider.layer)

          const loop = Context.get(context, AgentLoop)

          yield* loop.submit(id, 'Hello', 'Interrupt')

          yield* loop.run(id)

          return { threads, texts }
        }).pipe(Effect.scoped)

      const first = yield* answer('first')
      const second = yield* answer('second')

      expect([...first.threads]).toEqual(['first'])
      expect(first.texts).toEqual([expect.stringContaining('from first')])
      expect([...second.threads]).toEqual(['second'])
      expect(second.texts).toEqual([expect.stringContaining('from second')])
    }),
  ))

test('publishes a closed exec and its start together before a nested patch can run', () =>
  run(
    Effect.gen(function* () {
      const reply = yield* delayedReply
      const { directory, start } = yield* environment(reply)
      const id = ThreadId.make('patch')
      const file = join(directory, 'result.txt')
      const fs = yield* FileSystem.FileSystem
      const published: Array<string> = []
      const finished = yield* Deferred.make<void>()
      const patch = '*** Begin Patch\n*** Add File: result.txt\n+saved\n*** End Patch'

      const provider = scriptedProvider([
        () => {
          reply.hold('Append')

          return Stream.make(
            exec('change', `await tools.apply_patch(${JSON.stringify(patch)})`),
          ).pipe(
            Stream.concat(
              Stream.fromEffect(Deferred.await(finished).pipe(Effect.as(responseEnded('ToolUse')))),
            ),
          )
        },
        stop,
      ])

      const context = yield* start((output) => {
        if (output._tag !== 'EventAppended') {
          return
        }

        const { event } = output

        published.push(`${event.sequence}:${event._tag}`)

        if (event._tag === 'CellStarted') {
          reply.hold('Append')
        }

        if (event._tag === 'ToolCallFinished' && !event.nested) {
          Deferred.doneUnsafe(finished, Effect.void)
        }
      }, provider.layer)

      const loop = Context.get(context, AgentLoop)
      const store = Context.get(context, ThreadStore)

      yield* loop.submit(id, 'Write the file.', 'Interrupt')

      const running = yield* Effect.forkChild(loop.run(id))
      const opened = yield* reply.next

      const snapshot = Effect.gen(function* () {
        const events = yield* store.read(id)

        return { events, published: [...published], exists: yield* fs.exists(file) }
      })

      const outer = yield* snapshot.pipe(Effect.ensuring(Effect.sync(opened)))
      const nested = yield* reply.next
      const inner = yield* snapshot.pipe(Effect.ensuring(Effect.sync(nested)))

      yield* Fiber.join(running)

      expect(outer.events).toMatchObject([
        { _tag: 'InputQueued' },
        { _tag: 'InputAccepted' },
        { _tag: 'ItemCompleted', item: { toolCallId: 'change' } },
        { _tag: 'ToolCallStarted', toolCallId: 'change' },
      ])

      expect(outer.published).toEqual(['1:InputQueued', '2:InputAccepted'])
      expect(outer.exists).toBe(false)

      expect(inner.events.at(-1)).toMatchObject({
        _tag: 'ToolCallStarted',
        nested: { name: 'apply_patch' },
        sequence: 6,
      })

      expect(inner.published).toEqual([
        '1:InputQueued',
        '2:InputAccepted',
        '3:ItemCompleted',
        '4:ToolCallStarted',
        '5:CellStarted',
      ])

      expect(inner.exists).toBe(false)
      expect(yield* fs.readFileString(file)).toBe('saved\n')

      expect(published).toEqual(
        (yield* store.read(id)).map((event) => `${event.sequence}:${event._tag}`),
      )
    }),
  ))

test.each([
  { action: 'cancel', event: 'RunCancelled', tail: [] },
  {
    action: 'interrupt',
    event: 'InputQueued',
    tail: [{ _tag: 'InputAccepted' }, { _tag: 'ResponseEnded' }, { _tag: 'RunEnded' }],
  },
] as const)(
  'a call closing behind a committed $action never gets a start',
  ({ action, event, tail }) =>
    run(
      Effect.gen(function* () {
        const reply = yield* delayedReply
        const { start } = yield* environment(reply)
        const id = ThreadId.make('cancelling')
        const ready = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const decoding = yield* Deferred.make<void>()

        const provider = scriptedProvider([
          () =>
            Stream.fromEffect(
              Effect.gen(function* () {
                yield* Deferred.succeed(ready, undefined)

                yield* Deferred.await(release)

                return toolCall('exec', 'late', {
                  get code() {
                    Deferred.doneUnsafe(decoding, Effect.void)

                    return 'text(42)'
                  },
                })
              }),
            ),
          stop,
        ])

        const context = yield* start(() => undefined, provider.layer)
        const loop = Context.get(context, AgentLoop)
        const store = Context.get(context, ThreadStore)

        yield* loop.submit(id, 'Compute.', 'Interrupt')

        const running = yield* Effect.forkChild(loop.run(id))

        yield* Deferred.await(ready)

        reply.hold('Append')

        const cancelling = yield* Effect.forkChild(
          action === 'cancel'
            ? loop.cancel(id)
            : Effect.asVoid(loop.submit(id, 'Change.', 'Interrupt')),
        )

        const cancelled = yield* reply.next

        yield* Deferred.succeed(release, undefined)

        yield* Deferred.await(decoding).pipe(Effect.ensuring(Effect.sync(cancelled)))

        yield* Fiber.join(cancelling)

        yield* Fiber.join(running)

        expect(yield* store.read(id)).toMatchObject([
          { _tag: 'InputQueued' },
          { _tag: 'InputAccepted' },
          { _tag: event },
          { _tag: 'ItemCompleted', item: { toolCallId: 'late' } },
          { _tag: 'ToolCallFinished', toolCallId: 'late', outcome: { _tag: 'Cancelled' } },
          ...tail,
        ])
      }),
    ),
)

test('a lost exec reply publishes neither event and recovery retires the call without dispatch', () =>
  run(
    Effect.gen(function* () {
      const reply = yield* delayedReply
      const { start } = yield* environment(reply)
      const id = ThreadId.make('uncertain')
      const published: Array<number> = []

      const provider = scriptedProvider([
        () => {
          reply.loseAppend('Close')

          return Stream.make(exec('lost', 'text(42)'), responseEnded('ToolUse'))
        },
        stop,
      ])

      const context = yield* start((output) => {
        if (output._tag === 'EventAppended') {
          published.push(output.event.sequence)
        }
      }, provider.layer)

      const loop = Context.get(context, AgentLoop)
      const store = Context.get(context, ThreadStore)

      yield* loop.submit(id, 'Compute.', 'Interrupt')

      expect(yield* Effect.flip(loop.run(id))).toMatchObject({
        _tag: 'ThreadStoreError',
        operation: 'append',
      })

      expect(published).toEqual([1, 2, 5])
      expect(provider.requests).toHaveLength(1)

      yield* loop.run(id)

      expect(yield* store.read(id)).toMatchObject([
        { _tag: 'InputQueued' },
        { _tag: 'InputAccepted' },
        { _tag: 'ItemCompleted', item: { toolCallId: 'lost' } },
        { _tag: 'ToolCallStarted', toolCallId: 'lost' },
        { _tag: 'RunPaused', reason: 'ThreadStoreFailed' },
        { _tag: 'ToolCallFinished', toolCallId: 'lost', outcome: { _tag: 'InterruptedByRestart' } },
        { _tag: 'ResponseEnded', decision: 'End' },
        { _tag: 'RunEnded' },
      ])

      expect(published).toEqual([1, 2, 5, 6, 7, 8])
      expect(provider.requests).toHaveLength(2)
    }),
  ))
