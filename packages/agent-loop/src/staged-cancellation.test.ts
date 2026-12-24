import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'

import {
  exec,
  loopLayer,
  responseEnded,
  scriptedProvider,
  stop,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ProviderError } from './model-provider.ts'
import { stagedThreadScenario } from './staged-thread.fixture.ts'
import { ThreadStore } from './thread-store.ts'

const queued = InputId.make('queued')
const submit = InputId.make('message')
const next = InputId.make('next')

const rejectedFinish = (command: 'cancel' | 'cancelInput' | 'submit' | 'release') =>
  stagedThreadScenario((store, db) => {
    const running = Deferred.makeUnsafe<void>()
    const released = Deferred.makeUnsafe<void>()
    const ended = Deferred.makeUnsafe<void>()

    const refused = Deferred.makeUnsafe<void>()
    const observed: Array<string> = []
    const marks: Array<string> = []

    const tools = [
      testTool('hold', {
        lockMode: 'none',
        run: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(running, undefined)

            yield* Deferred.await(released)

            return 'released'
          }),
      }),
      testTool('quick', {
        lockMode: 'none',
        run: () => Effect.as(Deferred.await(running), 'done'),
      }),
      testTool('mark', { lockMode: 'none', run: () => Effect.sync(() => marks.push('launched')) }),
    ]

    const source =
      'await Promise.allSettled([tools.hold({}), tools.quick({})]); await tools.mark({})'

    const provider = scriptedProvider([
      () => Stream.make(exec('parent', source), responseEnded('ToolUse')),
      stop,
    ])

    const instrumented = ThreadStore.of({
      ...store,
      recover: (id, stop) =>
        store
          .recover(id, stop)
          .pipe(
            Effect.tap(() =>
              command === 'release'
                ? Effect.andThen(Deferred.succeed(released, undefined), Deferred.await(ended))
                : Effect.void,
            ),
          ),
      stageCellEnd: (...args) =>
        store.stageCellEnd(...args).pipe(Effect.ensuring(Deferred.succeed(ended, undefined))),
      stage: (id, events, output) =>
        store.stage(id, events, output).pipe(
          Effect.tap(() => {
            const end = events[0]

            if (end?._tag === 'CellEnded') {
              return Deferred.succeed(ended, undefined)
            }

            return end?._tag === 'ToolCallFinished' && end.nested
              ? Deferred.succeed(refused, undefined)
              : Effect.void
          }),
        ),
    })

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* store.own(thread, ({ _tag }) => observed.push(_tag))

      db.run(
        "CREATE TRIGGER refuse BEFORE INSERT ON thread_events WHEN json_extract(NEW.payload,'$._tag')='ToolCallFinished' AND json_extract(NEW.payload,'$.nested.cellId') IS NOT NULL BEGIN SELECT RAISE(ABORT,'refused'); END",
      )

      yield* loop.submit(thread, 'go', 'Interrupt', submit)

      const run = yield* Effect.forkChild(Effect.exit(loop.run(thread)))

      yield* Deferred.await(refused)

      const failure = yield* Effect.flip(store.settle(thread))

      db.run('DROP TRIGGER refuse')

      if (command === 'cancelInput') {
        yield* loop.submit(thread, 'later', 'FollowUp', queued)

        yield* loop.cancelInput(thread, queued)
      } else if (command === 'cancel') {
        yield* loop.cancel(thread)
      } else {
        yield* loop.submit(thread, 'later', 'FollowUp', queued)

        yield* loop.withdrawInput(thread, queued)

        expect(yield* Effect.flip(store.settle(thread))).toBe(failure)
        expect(yield* Effect.flip(store.readForRun(thread))).toBe(failure)

        expect(
          yield* Effect.flip(store.stage(thread, [{ _tag: 'InputWithdrawn', inputId: next }])),
        ).toBe(failure)

        if (command === 'submit') {
          yield* loop.cancel(thread)
        } else {
          yield* loop.requestContinuation(thread, next)
        }
      }

      const exit = yield* Fiber.join(run)
      const saved = yield* store.read(thread)

      expect(observed).toEqual(saved.map((event) => event._tag))
      expect(marks).toEqual([])
      expect(provider.requests.length).toBe(1)

      return { result: exit._tag, saved: observed, tail: saved.slice(-4) }
    }).pipe(
      Effect.provide(loopLayer(provider.layer, tools, Layer.succeed(ThreadStore, instrumented))),
    )
  })

const live = [
  'InputQueued',
  'InputAccepted',
  'ItemCompleted',
  'ToolCallStarted',
  'ResponseEnded',
  'CellStarted',
  'ToolCallStarted',
  'ToolCallStarted',
]

const stopped = ['RunCancelled', 'ToolCallFinished', 'ToolCallFinished', 'CellEnded']

test('cancel commits before live shutdown and preserves the closing facts after a refused nested result', async () => {
  const { result, saved, tail } = await rejectedFinish('cancel')

  expect(result).toBe('Success')
  expect(saved).toEqual([...live, ...stopped])

  expect(tail).toMatchObject([
    { _tag: 'RunCancelled' },
    { _tag: 'ToolCallFinished', toolCallId: 'parent', cellDelivery: { status: 'Yielded' } },
    { _tag: 'ToolCallFinished', outcome: { _tag: 'Cancelled' } },
    { _tag: 'CellEnded', status: 'Interrupted' },
  ])
})

test('cancelInput can claim a later queued input and stop the failed run', async () => {
  const { saved, tail } = await rejectedFinish('cancelInput')

  expect(saved).toEqual([...live, 'InputQueued', 'InputAccepted', ...stopped])
  expect(tail[0]?._tag).toBe('RunCancelled')
})

test('submission and withdrawal persist on a failed owner without clearing its failure', async () => {
  const { saved } = await rejectedFinish('submit')

  expect(saved).toEqual([...live, 'InputQueued', 'InputWithdrawn', ...stopped])
})

test('a continuation interleaving with a failed run cannot unblock a side effect or another provider request', async () => {
  const { result, saved } = await rejectedFinish('release')

  expect(result).toBe('Failure')
  expect(saved.slice(0, 11)).toEqual([...live, 'InputQueued', 'InputWithdrawn', 'InputQueued'])
  expect(saved).toContain('RunPaused')
})

test('answering a pending question after a failed write commits the pair only once', () =>
  stagedThreadScenario((store, db) => {
    const provider = scriptedProvider([
      () =>
        Stream.make(
          toolCall('ask', 'where', { questions: [{ question: 'Where?' }] }),
          responseEnded('ToolUse'),
        ),
    ])

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* store.own(thread)

      yield* loop.submit(thread, 'go', 'Interrupt', submit)

      yield* loop.run(thread)

      db.run(
        "CREATE TRIGGER refuse BEFORE INSERT ON thread_events BEGIN SELECT RAISE(ABORT,'refused'); END",
      )

      const failure = yield* Effect.flip(
        store.append(thread, { _tag: 'InputWithdrawn', inputId: queued }),
      )

      db.run('DROP TRIGGER refuse')

      expect(yield* loop.submit(thread, 'here', 'Interrupt', next)).toBe(next)
      expect(yield* loop.submit(thread, 'here', 'Interrupt', next)).toBe(next)
      expect(yield* Effect.flip(store.settle(thread))).toBe(failure)

      const saved = yield* store.read(thread)

      expect(saved.map((event) => event._tag)).toEqual([
        'InputQueued',
        'InputAccepted',
        'ItemCompleted',
        'ResponseEnded',
        'QuestionAsked',
        'QuestionAnswered',
        'ToolCallFinished',
      ])

      expect(saved.slice(-2)).toMatchObject([
        { _tag: 'QuestionAnswered', toolCallId: 'where', inputId: 'next', text: 'here' },
        {
          _tag: 'ToolCallFinished',
          toolCallId: 'where',
          outcome: { _tag: 'Completed', content: 'here' },
        },
      ])
    }).pipe(Effect.provide(loopLayer(provider.layer, [], Layer.succeed(ThreadStore, store))))
  }))

const pausedAfterFailure = (action: 'cancel' | 'resume') =>
  stagedThreadScenario((store, db) => {
    const running = Deferred.makeUnsafe<void>()

    const provider = scriptedProvider([
      () =>
        Stream.make(
          exec('parent', 'yield_control(); await tools.hold({})'),
          responseEnded('ToolUse'),
        ),
      () =>
        Stream.fromEffect(Deferred.await(running)).pipe(
          Stream.drain,
          Stream.concat(
            Stream.fail(
              new ProviderError({ reason: 'ProviderUnavailable', message: 'Lost provider' }),
            ),
          ),
        ),
    ])

    const hold = testTool('hold', {
      lockMode: 'none',
      run: () => Effect.andThen(Deferred.succeed(running, undefined), Effect.never),
    })

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* store.own(thread)

      yield* loop.submit(thread, 'start', 'Interrupt', submit)

      expect((yield* Effect.flip(loop.run(thread)))._tag).toBe('ProviderError')

      db.run(
        "CREATE TRIGGER refuse BEFORE INSERT ON thread_events BEGIN SELECT RAISE(ABORT,'refused'); END",
      )

      yield* Effect.flip(store.append(thread, { _tag: 'InputWithdrawn', inputId: queued }))

      db.run('DROP TRIGGER refuse')

      if (action === 'cancel') {
        yield* loop.cancel(thread)
      } else {
        expect((yield* Effect.flip(loop.run(thread)))._tag).toBe('ThreadStoreError')
      }

      return yield* store.read(thread)
    }).pipe(Effect.provide(loopLayer(provider.layer, [hold], Layer.succeed(ThreadStore, store))))
  })

test('cancelling a paused run records its live cell shutdown even after a later rejected write', async () => {
  const history = await pausedAfterFailure('cancel')

  expect(history.slice(-3)).toMatchObject([
    { _tag: 'RunCancelled' },
    { _tag: 'ToolCallFinished', outcome: { _tag: 'Cancelled' } },
    { _tag: 'CellEnded', status: 'Interrupted' },
  ])
})

test('a failed resume stops the paused run before recovering its writes', async () => {
  const history = await pausedAfterFailure('resume')

  expect(history.slice(-3)).toMatchObject([
    { _tag: 'ToolCallFinished', outcome: { _tag: 'Cancelled' } },
    { _tag: 'CellEnded', status: 'Interrupted' },
    { _tag: 'RunPaused' },
  ])
})

const followUp = {
  _tag: 'InputQueued',
  inputId: next,
  text: 'next',
  delivery: 'FollowUp',
  attachments: [],
  mentions: [],
} as const

const fromAnotherProcess = (db: Database, event: (runId: string | null) => object) => {
  const run = db
    .query<{ runId: string }, []>(
      "SELECT json_extract(payload, '$.runId') AS runId FROM thread_events WHERE json_extract(payload, '$._tag') = 'InputAccepted'",
    )
    .get()

  db.query(
    'INSERT INTO thread_events (thread_id, sequence, recorded_at, payload) SELECT ?, MAX(sequence) + 1, 0, ? FROM thread_events',
  ).run(thread, JSON.stringify(event(run?.runId ?? null)))
}

const cancelFromAnotherProcess = (db: Database) =>
  fromAnotherProcess(db, (runId) => ({ _tag: 'RunCancelled', runId }))

const yieldedCell = () =>
  Stream.make(exec('parent', 'yield_control(); await tools.hold({})'), responseEnded('ToolUse'))

test.each([
  { moment: 'during the response', races: 'response', events: [responseEnded()] },
  { moment: 'at the end decision', races: 'read', events: [responseEnded()] },
  {
    moment: 'before the next request',
    races: 'read',
    events: [exec('last', 'text("done")'), responseEnded('ToolUse')],
  },
] as const)(
  'a cancellation from another process $moment stops the live tools and starts the queued input',
  ({ races, events }) =>
    stagedThreadScenario((store, db) => {
      const entered = Deferred.makeUnsafe<void>()
      const closed = Deferred.makeUnsafe<void>()
      let cancelled = false

      const race = Effect.suspend(() => {
        cancelled = true

        fromAnotherProcess(db, () => followUp)

        cancelFromAnotherProcess(db)

        return Effect.orDie(store.stage(thread, [{ _tag: 'InputWithdrawn', inputId: queued }]))
      })

      const provider = scriptedProvider([
        yieldedCell,
        () =>
          Stream.fromEffect(
            Effect.andThen(
              Deferred.await(entered),
              races === 'response'
                ? Effect.andThen(race, Effect.orDie(store.settle(thread)))
                : Effect.void,
            ),
          ).pipe(Stream.drain, Stream.concat(Stream.fromIterable(events))),
        stop,
      ])

      const hold = testTool('hold', {
        lockMode: 'none',
        run: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(closed, undefined)),
          ),
      })

      const raced = ThreadStore.of({
        ...store,
        readForRun: (...args) =>
          Effect.tap(store.readForRun(...args), () =>
            cancelled || provider.requests.length !== 2 ? Effect.void : race,
          ),
      })

      return Effect.gen(function* () {
        const loop = yield* AgentLoop

        yield* store.own(thread)

        yield* loop.submit(thread, 'go', 'Interrupt', submit)

        yield* loop.run(thread)

        expect(Deferred.isDoneUnsafe(closed)).toBe(true)
        expect(provider.requests).toHaveLength(3)

        const saved = yield* store.read(thread)

        expect(saved.slice(-5)).toMatchObject([
          { _tag: 'ToolCallFinished', outcome: { _tag: 'Cancelled' } },
          { _tag: 'CellEnded', status: 'Interrupted' },
          { _tag: 'InputAccepted', inputId: next },
          { _tag: 'ResponseEnded' },
          { _tag: 'RunEnded' },
        ])

        expect(saved.filter((event) => event._tag === 'RunEnded')).toHaveLength(1)
      }).pipe(Effect.provide(loopLayer(provider.layer, [hold], Layer.succeed(ThreadStore, raced))))
    }),
)

test('an input withdrawn while a cancelled run closes its cells is not accepted', () =>
  stagedThreadScenario((store, db) => {
    const entered = Deferred.makeUnsafe<void>()

    const provider = scriptedProvider([
      yieldedCell,
      () =>
        Stream.fromEffect(
          Effect.map(Deferred.await(entered), () => {
            fromAnotherProcess(db, () => followUp)

            cancelFromAnotherProcess(db)

            return responseEnded()
          }),
        ),
      stop,
    ])

    const hold = testTool('hold', {
      lockMode: 'none',
      run: () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(
            Effect.sync(() =>
              fromAnotherProcess(db, () => ({ _tag: 'InputWithdrawn', inputId: next })),
            ),
          ),
        ),
    })

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* store.own(thread)

      yield* loop.submit(thread, 'go', 'Interrupt', submit)

      yield* loop.run(thread)

      const saved = yield* store.read(thread)

      expect(saved.at(-1)).toMatchObject({ _tag: 'CellEnded', status: 'Interrupted' })
      expect(provider.requests).toHaveLength(2)
    }).pipe(Effect.provide(loopLayer(provider.layer, [hold], Layer.succeed(ThreadStore, store))))
  }))

test('a provider failure does not pause a run that another process cancelled', () =>
  stagedThreadScenario((store, db) => {
    const entered = Deferred.makeUnsafe<void>()
    const closed = Deferred.makeUnsafe<void>()

    const provider = scriptedProvider([
      yieldedCell,
      () =>
        Stream.fromEffect(
          Effect.andThen(Deferred.await(entered), () => {
            cancelFromAnotherProcess(db)

            return Effect.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Refused' }))
          }),
        ),
      stop,
    ])

    const hold = testTool('hold', {
      lockMode: 'none',
      run: () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(closed, undefined)),
        ),
    })

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      const attempt = Effect.scoped(
        Effect.andThen(store.own(thread), Effect.exit(loop.run(thread))),
      )

      yield* loop.submit(thread, 'go', 'Interrupt', submit)

      expect((yield* attempt)._tag).toBe('Failure')
      expect(Deferred.isDoneUnsafe(closed)).toBe(true)
      expect((yield* attempt)._tag).toBe('Success')
      expect(provider.requests).toHaveLength(2)

      expect((yield* store.read(thread)).slice(-3)).toMatchObject([
        { _tag: 'RunCancelled' },
        { _tag: 'ToolCallFinished', outcome: { _tag: 'Cancelled' } },
        { _tag: 'CellEnded', status: 'Interrupted' },
      ])
    }).pipe(Effect.provide(loopLayer(provider.layer, [hold], Layer.succeed(ThreadStore, store))))
  }))

test('a successful outside input cannot authorize a nested tool whose own start was rejected', () =>
  stagedThreadScenario((store, db) => {
    const ready = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    const launches: Array<string> = []

    const provider = scriptedProvider([
      () => Stream.make(exec('parent', 'await tools.mark({})'), responseEnded('ToolUse')),
      stop,
    ])

    const mark = testTool('mark', {
      lockMode: 'none',
      run: () => Effect.sync(() => launches.push('mark')),
    })

    const held = ThreadStore.of({
      ...store,
      stageCall: (id, event) =>
        Effect.tap(store.stageCall(id, event), () =>
          Effect.andThen(Deferred.succeed(ready, undefined), Deferred.await(release)),
        ),
    })

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* store.own(thread)

      db.run(
        "CREATE TRIGGER refuse BEFORE INSERT ON thread_events WHEN json_extract(NEW.payload,'$.nested.name')='mark' BEGIN SELECT RAISE(ABORT,'refused'); END",
      )

      yield* loop.submit(thread, 'go', 'Interrupt', submit)

      const run = yield* Effect.forkChild(Effect.exit(loop.run(thread)))

      yield* Deferred.await(ready)

      yield* Effect.flip(store.settle(thread))

      db.run('DROP TRIGGER refuse')

      yield* loop
        .submit(thread, 'later', 'FollowUp', queued)
        .pipe(Effect.ensuring(Deferred.succeed(release, undefined)))

      expect((yield* Fiber.join(run))._tag).toBe('Failure')
      expect(launches).toEqual([])
      expect(provider.requests.length).toBe(1)

      expect((yield* store.read(thread)).slice(-2)).toMatchObject([
        { _tag: 'InputQueued', inputId: 'queued' },
        { _tag: 'RunPaused' },
      ])
    }).pipe(Effect.provide(loopLayer(provider.layer, [mark], Layer.succeed(ThreadStore, held))))
  }))
