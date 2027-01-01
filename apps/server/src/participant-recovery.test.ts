import { expect, test } from 'bun:test'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeInterruptedRuns } from './interrupted-runs.ts'
import { Participants } from './participants.ts'
import { reply, run, serve, tagged, threadProject } from './scenario.test-utils.ts'
import { ThreadExecution } from './thread-execution.ts'
import { setCollaboration } from './thread-requests.fixture.ts'

const participant = ThreadId.make('55bae772-6877-42fc-aa61-9398cd960b10')
const inputId = InputId.make('review')

const fixture = Effect.gen(function* () {
  const { database, directory, cwd, id: conversation } = yield* threadProject
  const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)

  yield* catalog.participants.place(
    {
      conversation,
      id: participant,
      title: 'Reviewer',
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
    },
    { cwd, project: cwd, systemPrompt: 'Review.' },
  )

  const request = { conversation, participant, inputId, text: 'Check the first change.' }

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

  return { database, request, start }
})

test('withdraws a directed receipt interrupted before admission and accepts a fresh send after restart', () =>
  run(
    Effect.gen(function* () {
      const { database, request, start } = yield* fixture
      const provider = scriptedProvider([reply('Reviewed.')])
      const service = yield* ModelProvider.pipe(Effect.provide(provider.layer))
      const entering = yield* Deferred.make<void>()

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { message, view } = yield* start({
            ...provider,
            layer: Layer.succeed(ModelProvider, {
              ...service,
              bindAtLaunch: () =>
                Effect.andThen(Deferred.succeed(entering, undefined), Effect.interrupt),
            }),
          })

          expect(yield* message(request)).toBe(inputId)

          yield* Deferred.await(entering)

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
      const { database, request, start } = yield* fixture
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const runId = RunId.make('interrupted')

      yield* store.appendBatch(participant, [
        {
          _tag: 'InputQueued',
          conversation: request.conversation,
          inputId,
          delivery: 'FollowUp',
          text: request.text,
          mentions: [],
          attachments: [],
        },
        { _tag: 'InputAccepted', inputId, runId },
      ])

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
      const { database, request, start } = yield* fixture
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const runId = RunId.make('prior')
      const prior = InputId.make('prior')

      const queued = {
        _tag: 'InputQueued',
        inputId,
        delivery: 'FollowUp',
        text: request.text,
        mentions: [],
        attachments: [],
      } as const

      const directed = { ...queued, conversation: request.conversation }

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
