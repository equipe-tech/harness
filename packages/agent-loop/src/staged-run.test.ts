import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { Clock, Deferred, Effect, Fiber, FileSystem, Layer, Stream } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { observeRun, RunObserver } from '../../thread-runtime/src/run-observation.ts'
import {
  assistantText,
  exec,
  hold,
  loopLayer,
  responseEnded,
  scriptedProvider,
  stop,
  testTool,
  thread,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ProviderError } from './model-provider.ts'
import { threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'
import type { Tool } from './tool-registry.ts'

const tags = (db: Database) =>
  db
    .query<{ tag: string }, []>(
      "SELECT json_extract(payload,'$._tag') AS tag FROM thread_events ORDER BY sequence",
    )
    .all()
    .map(({ tag }) => tag)

const attempt = <A, E>(
  program: (
    db: Database,
    observed: Array<string>,
  ) => {
    readonly scripts: Parameters<typeof scriptedProvider>[0]
    readonly tools?: ReadonlyArray<Tool>
    readonly run: (
      loop: AgentLoop['Service'],
      store: ThreadStore['Service'],
    ) => Effect.Effect<A, E, Scope.Scope>
  },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'run.sqlite')
    using db = new Database(filename)
    const observed: Array<string> = []
    const { scripts, tools, run } = program(db, observed)
    const provider = scriptedProvider(scripts)

    const observer = Layer.succeed(RunObserver, (output) => {
      observed.push(output._tag === 'EventAppended' ? output.event._tag : output._tag)
    })

    const runtime = observeRun.pipe(
      Layer.provide([ThreadStore.sqlite(filename), provider.layer, observer]),
      Layer.orDie,
    )

    const result = yield* Effect.gen(function* () {
      const store = yield* ThreadStore

      return yield* run(yield* AgentLoop, store)
    }).pipe(
      Effect.scoped,
      Effect.provide(loopLayer(runtime, tools ?? [], runtime)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )

    return { result, observed, saved: tags(db), requests: provider.requests }
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const submit = (loop: AgentLoop['Service']) =>
  Effect.flatMap(loop.beginAttempt(thread), (owner) =>
    owner.submit({ inputId: InputId.make('input'), text: 'proposed' }, 'Run'),
  )

test('launch, title handoff, nested mutation and completion wait for their durable prefixes', async () => {
  const launches: Array<ReadonlyArray<string>> = []
  const mutations: Array<ReadonlyArray<string>> = []

  const { result, observed } = await attempt((db) => ({
    scripts: [
      () => {
        launches.push(tags(db))

        return Stream.make(exec('apply', 'await tools.mutate({})'), responseEnded('ToolUse'))
      },
      () => {
        launches.push(tags(db))

        return stop()
      },
    ],
    tools: [
      testTool('mutate', {
        lockMode: 'none',
        run: () =>
          Effect.sync(() => {
            mutations.push(tags(db))

            return 'done'
          }),
      }),
    ],
    run: (loop) =>
      Effect.gen(function* () {
        yield* submit(loop)

        yield* loop.run(thread)

        return tags(db)
      }),
  }))

  expect(launches[0]).toEqual(['InputQueued', 'InputAccepted'])
  expect(observed.slice(0, 3)).toEqual(['InputQueued', 'InputAccepted', 'InputHandoff'])

  expect(mutations).toEqual([
    [
      'InputQueued',
      'InputAccepted',
      'ItemCompleted',
      'ToolCallStarted',
      'ResponseEnded',
      'CellStarted',
      'ToolCallStarted',
    ],
  ])

  expect(launches[1]?.slice(-3)).toEqual(['ToolCallFinished', 'CellEnded', 'ToolCallFinished'])
  expect(result.slice(-2)).toEqual(['ResponseEnded', 'RunEnded'])
})

test('an exec cell can read while the writer is blocked but cannot reach the next launch early', async () => {
  const reads: Array<ReadonlyArray<string>> = []
  const launches: Array<ReadonlyArray<string>> = []

  await attempt((db) => ({
    scripts: [
      () => {
        db.run('BEGIN IMMEDIATE')

        return Stream.make(exec('inspect', 'await tools.read({})'), responseEnded('ToolUse'))
      },
      () => {
        launches.push(tags(db))

        return stop()
      },
    ],
    tools: [
      testTool('read', {
        lockMode: 'shared',
        run: () =>
          Effect.sync(() => {
            reads.push(tags(db))

            db.run('ROLLBACK')

            return 'ok'
          }),
      }),
    ],
    run: (loop) => Effect.andThen(submit(loop), loop.run(thread)),
  }))

  expect(reads).toEqual([['InputQueued', 'InputAccepted']])

  expect(launches[0]?.slice(-4)).toEqual([
    'ToolCallStarted',
    'ToolCallFinished',
    'CellEnded',
    'ToolCallFinished',
  ])
})

test('a refused acceptance permits neither handoff nor launch', async () => {
  const { requests, observed, result } = await attempt((db) => ({
    scripts: [stop],
    run: (loop) =>
      Effect.gen(function* () {
        db.run(
          "CREATE TRIGGER refused BEFORE INSERT ON thread_events WHEN json_extract(NEW.payload,'$._tag')='InputAccepted' BEGIN SELECT RAISE(ABORT,'refused'); END",
        )

        yield* submit(loop)

        return yield* Effect.flip(loop.run(thread))
      }),
  }))

  expect(result._tag).toBe('ThreadStoreError')
  expect(requests).toEqual([])
  expect(observed).not.toContain('InputHandoff')
})

test('a rejected tool intent suppresses invocation and recovers the open run to record its pause', async () => {
  let invoked = false

  const { saved, result } = await attempt((db) => ({
    scripts: [() => Stream.make(exec('change', 'await tools.write({})'), responseEnded('ToolUse'))],
    tools: [
      testTool('write', {
        lockMode: 'none',
        run: () =>
          Effect.sync(() => {
            invoked = true

            return 'done'
          }),
      }),
    ],
    run: (loop) =>
      Effect.gen(function* () {
        db.run(
          "CREATE TRIGGER refused BEFORE INSERT ON thread_events WHEN json_extract(NEW.payload,'$.nested.name')='write' BEGIN SELECT RAISE(ABORT,'refused'); END",
        )

        yield* submit(loop)

        return yield* Effect.flip(loop.run(thread))
      }),
  }))

  expect(invoked).toBe(false)
  expect(result._tag).toBe('ThreadStoreError')
  expect(saved.at(-1)).toBe('RunPaused')
  expect(saved).not.toContain('ToolCallFinished')
})

test('text and closure signals never pass a previously staged item', async () => {
  const { observed } = await attempt(() => ({
    scripts: [
      () =>
        Stream.make(
          assistantText('first'),
          { _tag: 'TextDelta', text: 'last' } as const,
          assistantText('last'),
          responseEnded(),
        ),
    ],
    run: (loop) => Effect.andThen(submit(loop), loop.run(thread)),
  }))

  expect(observed).toEqual([
    'InputQueued',
    'InputAccepted',
    'InputHandoff',
    'TextClosed',
    'ItemCompleted',
    'TextDelta',
    'TextClosed',
    'ItemCompleted',
    'ResponseEnded',
    'RunEnded',
  ])
})

test('a revision edit during acceptance replaces the prepared request without accepting twice', async () => {
  const { requests, saved } = await attempt((db) => ({
    scripts: [stop],
    run: (loop, store) =>
      Effect.gen(function* () {
        yield* loop.beginAttempt(thread)

        yield* loop.submit(thread, 'original', 'Interrupt')

        yield* store.readForRun(thread)

        db.run(
          "UPDATE thread_events SET payload=json_set(payload,'$.text','corrected') WHERE sequence=1",
        )

        yield* loop.run(thread)
      }),
  }))

  expect(requests[0]?.messages).toMatchObject([{ _tag: 'UserMessage', text: 'corrected' }])
  expect(requests[0]?.firstAcceptedSequence).toBe(2)
  expect(saved).toEqual(['InputQueued', 'InputAccepted', 'ResponseEnded', 'RunEnded'])
})

test('a foreign interrupt before a stop decision is accepted before ending the run', async () => {
  const { requests, saved } = await attempt((db) => ({
    scripts: [
      () => {
        db.run(
          'INSERT INTO thread_events(thread_id,sequence,recorded_at,payload) VALUES (?,3,100,?)',
          [
            thread,
            JSON.stringify({
              _tag: 'InputQueued',
              inputId: 'interrupt',
              text: 'also this',
              delivery: 'Interrupt',
              attachments: [],
              mentions: [],
            }),
          ],
        )

        return stop()
      },
      stop,
    ],
    run: (loop) => Effect.andThen(submit(loop), loop.run(thread)),
  }))

  expect(requests[1]?.messages.at(-1)).toMatchObject({ _tag: 'UserMessage', text: 'also this' })

  expect(saved).toEqual([
    'InputQueued',
    'InputAccepted',
    'InputQueued',
    'ResponseEnded',
    'InputAccepted',
    'ResponseEnded',
    'RunEnded',
  ])
})

test('a foreign interrupt keeps the yielded cell alive through the replacement request', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const cancelled = Deferred.makeUnsafe<void>()
  const alive: Array<boolean> = []

  const { saved, requests } = await attempt((db) => ({
    scripts: [
      () =>
        Stream.make(
          exec('pending', 'yield_control(); await tools.hold({})'),
          responseEnded('ToolUse'),
        ),
      () =>
        Stream.fromEffect(
          Effect.andThen(
            Deferred.await(entered),
            Effect.sync(() => {
              db.run(
                'INSERT INTO thread_events(thread_id, sequence, recorded_at, payload) SELECT ?, MAX(sequence) + 1, 100, ? FROM thread_events',
                [
                  thread,
                  JSON.stringify({
                    _tag: 'InputQueued',
                    inputId: 'interrupt',
                    text: 'stay',
                    delivery: 'Interrupt',
                    attachments: [],
                    mentions: [],
                  }),
                ],
              )

              return responseEnded()
            }),
          ),
        ),
      () => {
        alive.push(!Deferred.isDoneUnsafe(cancelled))

        return stop()
      },
    ],
    tools: [
      testTool('hold', {
        lockMode: 'none',
        run: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(cancelled, undefined)),
          ),
      }),
    ],
    run: (loop) => Effect.andThen(submit(loop), loop.run(thread)),
  }))

  expect(requests[2]?.messages.at(-1)).toMatchObject({ _tag: 'UserMessage', text: 'stay' })
  expect(alive).toEqual([true])
  expect(saved.slice(-3)).toEqual(['ToolCallFinished', 'CellEnded', 'RunEnded'])
})

test('a foreign edit during a retry wait invalidates the prepared request without a local write', async () => {
  const waiting = Deferred.makeUnsafe<void>()

  const { requests } = await attempt((db) => ({
    scripts: [
      () => Stream.fail(new ProviderError({ reason: 'StreamFailed', message: 'retry' })),
      stop,
    ],
    run: (loop) =>
      Effect.gen(function* () {
        yield* submit(loop)

        const clock = yield* TestClock.make()

        const running = yield* loop.run(thread).pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Effect.andThen(Deferred.succeed(waiting, undefined), clock.sleep(duration)),
          }),
          Effect.forkChild,
        )

        yield* Deferred.await(waiting)

        db.run(
          "UPDATE thread_events SET payload=json_set(payload,'$.text','edited during retry') WHERE sequence=1",
        )

        yield* clock.adjust('3 seconds')

        yield* Fiber.join(running)
      }),
  }))

  expect(requests[1]?.messages).toMatchObject([
    { _tag: 'UserMessage', text: 'edited during retry' },
  ])
})

test('provider interruption observes committed cancellation', async () => {
  const entered = Deferred.makeUnsafe<void>()
  let stopped: ReadonlyArray<string> = []

  await attempt((db) => ({
    scripts: [
      () =>
        hold(entered).pipe(
          Stream.ensuring(
            Effect.sync(() => {
              stopped = tags(db)
            }),
          ),
        ),
    ],
    run: (loop) =>
      Effect.gen(function* () {
        yield* submit(loop)

        const running = yield* Effect.forkChild(loop.run(thread))

        yield* Deferred.await(entered)

        yield* loop.cancel(thread)

        yield* Fiber.join(running)
      }),
  }))

  expect(stopped).toEqual(['InputQueued', 'InputAccepted', 'RunCancelled'])
})
