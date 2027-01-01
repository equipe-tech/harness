import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import { ReadSavedHistory } from '@harness/agent-loop/schema-update'
import { residentDatabaseWorkers, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer, Option, Stream } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { recordPlans } from '../../../packages/agent-loop/src/event-scan.test-utils.ts'
import { makeInterruptedRuns } from './interrupted-runs.ts'
import { Participants } from './participants.ts'
import {
  appendEvents,
  reply,
  run,
  serve,
  startedInput,
  tagged,
  threadProject,
} from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { ThreadExecution } from './thread-execution.ts'
import { setCollaboration } from './thread-requests.fixture.ts'

const key = ThreadId.make('55bae772-6877-42fc-aa61-9398cd960b10')
const inputId = InputId.make('review')

const onRelease = (execution: ThreadExecution['Service'], id: ThreadId) =>
  Effect.map(execution.changes.subscribe(id), ({ take }) =>
    take.pipe(Effect.repeat({ until: (events) => events.has('Released') })),
  )

const interruptFirstLaunch = Effect.fnUntraced(function* (
  provider: ReturnType<typeof scriptedProvider>,
) {
  const service = yield* ModelProvider.pipe(Effect.provide(provider.layer))
  const entering = yield* Deferred.make<void>()

  const layer = Layer.succeed(ModelProvider, {
    ...service,
    bindAtLaunch: () =>
      Effect.flatMap(Deferred.succeed(entering, undefined), (first) =>
        first ? Effect.interrupt : Effect.succeed(false),
      ),
  })

  return { provider: { ...provider, layer }, entered: Deferred.await(entering) }
})

const fixture = Effect.gen(function* () {
  const { database, directory, cwd, id: conversation } = yield* threadProject
  const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)

  const { id: participant } = yield* catalog.participants.place(
    {
      conversation,
      id: key,
      title: 'Reviewer',
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
    },
    { cwd, project: cwd, systemPrompt: 'Review.' },
  )

  const request = { conversation, participant, inputId, text: 'Check the first change.' }

  const queued = {
    _tag: 'InputQueued',
    inputId,
    delivery: 'FollowUp',
    text: request.text,
    mentions: [],
    attachments: [],
  } as const

  const directed = { ...queued, conversation }

  const start = Effect.fnUntraced(function* (provider: ReturnType<typeof scriptedProvider>) {
    const recovery = yield* makeInterruptedRuns(database, () => false)
    const execution = yield* serve(database, provider, directory)

    const services = yield* Layer.build(
      Participants.layer(database).pipe(Layer.provide(Layer.succeed(ThreadExecution, execution))),
    )

    const { message, watch } = Context.get(services, Participants)
    const view = Stream.runHead(watch(conversation)).pipe(Effect.map(Option.getOrThrow))

    yield* recovery.resume(execution)

    return { execution, message, view }
  })

  return { database, participant, request, queued, directed, start }
})

test('repairs a missing conversation index on startup without changing ordinary history', () =>
  run(
    Effect.gen(function* () {
      const { database, request, start } = yield* fixture
      const runId = RunId.make('ordinary')

      const saved = yield* appendEvents(database, request.conversation, [
        ...startedInput(inputId, runId),
        { _tag: 'RunEnded', runId },
      ]).pipe(Effect.provide(residentDatabaseWorkers(database)))

      using db = new Database(database)

      db.run('DROP INDEX thread_events_conversation')

      yield* Effect.gen(function* () {
        const index = db.query(
          "SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'thread_events_conversation'",
        )

        let before: Array<unknown> | undefined

        const { view } = yield* start(scriptedProvider([])).pipe(
          Effect.provideService(ReadSavedHistory, () =>
            Effect.sync(() => {
              before = index.values()
            }),
          ),
        )

        const indexRows = index.values()

        expect(before).toEqual([])
        expect(indexRows).toEqual([['thread_events_conversation']])
        expect(yield* savedEvents(database, request.conversation)).toEqual(saved)
        expect((yield* view).messages).toEqual([])
      }).pipe(Effect.provide(residentDatabaseWorkers(database)))
    }),
  ))

test('retries a queued directed receipt before restart without duplicating the exchange', () =>
  run(
    Effect.gen(function* () {
      const { database, participant, request, start } = yield* fixture
      const provider = scriptedProvider([reply('Reviewed.')])
      const launch = yield* interruptFirstLaunch(provider)
      const { message, view, execution } = yield* start(launch.provider)
      const released = yield* onRelease(execution, participant)

      expect(yield* message(request)).toBe(inputId)

      yield* launch.entered

      yield* released

      expect((yield* view).messages).toMatchObject([{ inputId, state: 'Queued' }])
      expect(yield* message(request)).toBe(inputId)

      yield* Stream.runDrain(execution.follow({ id: participant, after: 0, resume: false }))

      const saved = yield* savedEvents(database, participant)
      const { messages } = yield* view

      expect(tagged(saved, 'InputQueued').map((event) => event.inputId)).toEqual([inputId])
      expect(tagged(saved, 'InputAccepted').map((event) => event.inputId)).toEqual([inputId])
      expect(provider.requests).toHaveLength(1)
      expect(messages).toHaveLength(1)

      expect(messages).toMatchObject([{ inputId, state: 'Completed', answer: 'Reviewed.' }])
    }),
  ))

const refuseAdmission = (db: Database) =>
  db.run(`CREATE TRIGGER reject_admission BEFORE INSERT ON thread_events
    WHEN json_extract(NEW.payload, '$._tag') = 'InputAccepted'
    BEGIN SELECT RAISE(ABORT, 'admission failed'); END`)

for (const delivery of ['new send', 'queued retry']) {
  test(`withdraws a directed receipt when collaboration is revoked before admission of a ${delivery}`, () =>
    run(
      Effect.gen(function* () {
        const { database, participant, request, directed, start } = yield* fixture
        const provider = scriptedProvider([reply('Unauthorized.')])
        const service = yield* ModelProvider.pipe(Effect.provide(provider.layer))

        yield* Effect.gen(function* () {
          const { message, execution, view } = yield* start({
            ...provider,
            layer: Layer.succeed(ModelProvider, {
              ...service,
              bindAtLaunch: () => setCollaboration(database, false).pipe(Effect.as(false)),
            }),
          })

          const released = yield* onRelease(execution, participant)

          if (delivery === 'queued retry') {
            yield* appendEvents(database, participant, [directed])
          }

          const outcome = yield* message(request).pipe(
            Effect.match({
              onFailure: ({ reason }) => reason,
              onSuccess: (saved) => saved,
            }),
          )

          yield* released

          const saved = yield* savedEvents(database, participant)

          expect(outcome).toBe(delivery === 'queued retry' ? 'Unauthorized' : inputId)
          expect(provider.requests).toHaveLength(0)
          expect(saved.map(({ _tag }) => _tag)).toEqual(['InputQueued', 'InputWithdrawn'])
          expect((yield* view).messages).toMatchObject([{ inputId, state: 'Cancelled' }])
        }).pipe(Effect.provide(residentDatabaseWorkers(database)))
      }),
    ))
}

test('a private launch skips an interrupted directed receipt until its exact retry', () =>
  run(
    Effect.gen(function* () {
      const { database, participant, request, start } = yield* fixture
      const provider = scriptedProvider([reply('Private.'), reply('Reviewed.')])
      const launch = yield* interruptFirstLaunch(provider)
      const { message, view, execution } = yield* start(launch.provider)
      const released = yield* onRelease(execution, participant)

      expect(yield* message(request)).toBe(inputId)

      yield* launch.entered

      yield* released

      const other = InputId.make('private')

      expect(yield* execution.submit({ id: participant, inputId: other, text: 'Mine.' })).toBe(
        other,
      )

      yield* released

      const saved = yield* savedEvents(database, participant)

      expect(tagged(saved, 'InputAccepted').map((event) => event.inputId)).toEqual([other])
      expect(provider.requests).toHaveLength(1)

      expect(provider.requestAt(0).messages).toEqual([
        { _tag: 'UserMessage', text: 'Mine.', attachments: [], mentions: [] },
      ])

      expect((yield* view).messages).toMatchObject([{ inputId, state: 'Queued' }])
      expect(yield* message(request)).toBe(inputId)

      yield* released

      expect(provider.requests).toHaveLength(2)
      expect(provider.requestAt(1).messages.at(-1)).toMatchObject({ text: request.text })

      expect((yield* view).messages).toMatchObject([
        { inputId, state: 'Completed', answer: 'Reviewed.' },
      ])
    }),
  ))

test('withdraws only the directed receipt when live admission fails and permits a fresh send', () =>
  run(
    Effect.gen(function* () {
      const { database, participant, request, start } = yield* fixture
      const provider = scriptedProvider([reply('Reviewed.')])

      yield* Effect.gen(function* () {
        const { message, view, execution } = yield* start(provider)
        const released = yield* onRelease(execution, participant)
        const ordinaryReleased = yield* onRelease(execution, request.conversation)

        using db = new Database(database)

        refuseAdmission(db)

        expect(
          yield* execution.submit({ id: request.conversation, inputId, text: 'Private.' }),
        ).toBe(inputId)

        yield* ordinaryReleased

        expect(yield* message(request)).toBe(inputId)

        yield* released

        db.run('DROP TRIGGER reject_admission')

        expect(yield* savedEvents(database, request.conversation)).toMatchObject([
          { _tag: 'InputQueued', inputId },
        ])

        expect(yield* savedEvents(database, participant)).toMatchObject([
          { _tag: 'InputQueued', inputId },
          { _tag: 'InputWithdrawn', inputId },
        ])

        expect((yield* view).messages).toMatchObject([{ inputId, state: 'Cancelled' }])

        const fresh = InputId.make('fresh')

        expect(yield* message({ ...request, inputId: fresh, text: 'Check again.' })).toBe(fresh)

        yield* Stream.runDrain(execution.follow({ id: participant, after: 0, resume: false }))

        expect(provider.requests).toMatchObject([
          { messages: [{ _tag: 'UserMessage', text: 'Check again.' }] },
        ])

        expect((yield* view).messages).toMatchObject([
          { inputId, state: 'Cancelled' },
          { inputId: fresh, state: 'Completed', answer: 'Reviewed.' },
        ])
      }).pipe(Effect.provide(residentDatabaseWorkers(database)))
    }),
  ))

test('settles a directed receipt if admission fails on a queued retry', () =>
  run(
    Effect.gen(function* () {
      const { database, participant, request, directed, start } = yield* fixture
      const provider = scriptedProvider([])
      const { message, view } = yield* start(provider)

      yield* appendEvents(database, participant, [directed])

      using db = new Database(database)

      refuseAdmission(db)

      expect(yield* Effect.flip(message(request))).toMatchObject({ reason: 'Unavailable' })
      expect((yield* view).messages).toMatchObject([{ inputId, state: 'Cancelled' }])
      expect(provider.requests).toEqual([])
    }),
  ))

test('leaves an admitted directed receipt intact when its provider fails', () =>
  run(
    Effect.gen(function* () {
      const { database, participant, request, start } = yield* fixture
      const provider = scriptedProvider([])
      const { message, view, execution } = yield* start(provider)
      const released = yield* onRelease(execution, participant)

      expect(yield* message(request)).toBe(inputId)

      yield* released

      const saved = yield* savedEvents(database, participant)

      expect(tagged(saved, 'InputAccepted').map((event) => event.inputId)).toEqual([inputId])
      expect(tagged(saved, 'InputWithdrawn')).toEqual([])
      expect((yield* view).messages).toMatchObject([{ inputId, state: 'Paused' }])
      expect(yield* message(request)).toBe(inputId)
      expect(provider.requests).toHaveLength(1)
    }),
  ))

test('startup checks only pending directed receipts instead of scanning settled history', () =>
  run(
    Effect.gen(function* () {
      const { database, participant, directed } = yield* fixture
      const runId = RunId.make('past')

      const sql = Context.get(
        yield* Layer.build(threadDatabaseWriter(database)),
        SqlClient.SqlClient,
      )

      yield* appendEvents(database, participant, [
        directed,
        { _tag: 'InputAccepted', inputId, runId },
        { _tag: 'RunEnded', runId },
      ])

      const { transformer, plans } = recordPlans()

      yield* makeInterruptedRuns(database, () => false).pipe(
        Effect.provideService(Statement.CurrentTransformer, transformer),
      )

      const plan = (yield* plans(sql)).join('\n')

      expect(plan).not.toMatch(/thread_events_conversation/u)
      expect(plan).toMatch(/SCAN pending_participant_inputs/u)
    }),
  ))

test('withdraws a directed receipt interrupted before admission and accepts a fresh send after restart', () =>
  run(
    Effect.gen(function* () {
      const { database, participant, request, start } = yield* fixture
      const provider = scriptedProvider([reply('Reviewed.')])
      const launch = yield* interruptFirstLaunch(provider)

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { message, view } = yield* start(launch.provider)

          expect(yield* message(request)).toBe(inputId)

          yield* launch.entered

          expect((yield* view).messages).toMatchObject([{ inputId, state: 'Queued' }])
        }),
      )

      yield* Effect.gen(function* () {
        const { message, view, execution } = yield* start(provider)

        expect((yield* view).messages).toMatchObject([{ inputId, state: 'Cancelled' }])
        expect(provider.requests).toEqual([])
        expect(yield* Effect.flip(message(request))).toMatchObject({ reason: 'InvalidInput' })

        const fresh = InputId.make('fresh')

        expect(yield* message({ ...request, inputId: fresh, text: 'Check the new change.' })).toBe(
          fresh,
        )

        yield* Stream.runDrain(execution.follow({ id: participant, after: 0, resume: false }))

        expect(provider.requests).toMatchObject([
          { messages: [{ _tag: 'UserMessage', text: 'Check the new change.' }] },
        ])

        expect((yield* view).messages).toMatchObject([
          { inputId, state: 'Cancelled' },
          { inputId: fresh, state: 'Completed', answer: 'Reviewed.' },
        ])
      }).pipe(Effect.provide(residentDatabaseWorkers(database)))
    }),
  ))

test('reports a stale accepted run as interrupted instead of working forever', () =>
  run(
    Effect.gen(function* () {
      const { database, participant, directed, start } = yield* fixture
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const runId = RunId.make('interrupted')

      yield* store.appendBatch(participant, [directed, { _tag: 'InputAccepted', inputId, runId }])

      yield* TestClock.adjust('61 minutes')

      const provider = scriptedProvider([])
      const { view } = yield* start(provider)

      expect((yield* view).messages).toMatchObject([{ inputId, state: 'Failed' }])
      expect(provider.requests).toEqual([])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('withdraws only orphaned directed input once even when old and collaboration is off', () =>
  run(
    Effect.gen(function* () {
      const { database, participant, request, queued, directed, start } = yield* fixture
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const runId = RunId.make('prior')
      const prior = InputId.make('prior')

      yield* store.appendBatch(participant, [
        { ...directed, inputId: prior },
        { _tag: 'InputAccepted', inputId: prior, runId },
        { _tag: 'RunEnded', runId },
        directed,
      ])

      const privateInput = yield* store.append(request.conversation, queued)

      yield* setCollaboration(database, false)

      yield* TestClock.adjust('61 minutes')

      const provider = scriptedProvider([])

      yield* Effect.scoped(start(provider))

      const { message } = yield* start(provider)

      expect(yield* Effect.flip(message(request))).toMatchObject({ reason: 'Unauthorized' })
      expect(provider.requests).toEqual([])

      const withdrawn = tagged(yield* store.read(participant), 'InputWithdrawn')

      expect(withdrawn.map((event) => event.inputId)).toEqual([inputId])
      expect(yield* store.read(request.conversation)).toEqual([privateInput])
    }).pipe(Effect.provide(TestClock.layer())),
  ))
