import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { cancelSavedAgent } from '@harness/agent-loop/run-cancellation'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect } from 'effect'

import {
  loopScenario,
  scriptedProvider,
  stop,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { deliverAgent } from './agent-delivery.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import type { DeliveryServices } from './request-delivery.ts'
import { createThread, run, tagged } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ended, sent } from './thread-requests.events.fixture.ts'
import { projectPair } from './thread-requests.fixture.ts'

const request = InputId.make('review')
const runId = RunId.make('sender')

const archive = (database: string, id: ThreadId) =>
  Effect.flatMap(ThreadCatalog, (catalog) => catalog.archives.archive(id, 5)).pipe(
    Effect.provide(threadCatalogLayer(database)),
    Effect.orDie,
  )

const deliveryServices = (
  loop: AgentLoop['Service'],
  store: ThreadStore['Service'],
  beforeSubmit: Effect.Effect<void>,
  beforeRun: Effect.Effect<void>,
): DeliveryServices => ({
  changes: makeThreadChanges(),
  agentBusy: () => false,
  fetchBase: () => Effect.succeedNone,
  place: () => Effect.die('Unexpected placement'),
  cancelAgent: (id, inputId, requester) =>
    cancelSavedAgent(id, { inputId, requester }).pipe(
      Effect.provideService(ThreadStore, store),
      Effect.as('withdrawn' as const),
      Effect.orDie,
    ),
  resumeAgent: () => Effect.die('Unexpected wake'),
  resumeAcceptedAgent: () => Effect.die('Unexpected recovery'),
  submitAgent: (id, inputs, authorize) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void, WorkspaceError>()

      yield* deliverAgent(
        {
          ...loop,
          submit: (...args) => Effect.andThen(beforeSubmit, loop.submit(...args)),
          run: (...args) =>
            Effect.andThen(beforeRun, loop.run(...args)).pipe(
              Effect.tap(() => Deferred.succeed(started, undefined)),
            ),
        },
        {
          _tag: 'Agent',
          id,
          inputId: inputs[0].inputId,
          delivery: inputs,
          started,
          authorize,
        },
      ).pipe(
        Effect.catch((error) =>
          error._tag === 'WorkspaceError' ? Effect.fail(error) : Effect.die(error),
        ),
      )
    }),
})

const attemptDelivery = Effect.fnUntraced(function* (
  stage: 'Queue' | 'Accept' | 'Notify' | 'Archive',
) {
  const { database, source, target, policy, project, allow } = yield* projectPair

  const provider = scriptedProvider([stop])
  const notification = stage === 'Notify' || stage === 'Archive'

  const revoke = stage === 'Archive' ? archive(database, target) : allow(false)

  const program = Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore

    const intent = yield* store.append(source, {
      _tag: 'ThreadRequested',
      request,
      runId,
      toolCallId: ToolCallId.make('send'),
      target,
      text: 'Review.',
      notify: true,
    })

    if (intent._tag !== 'ThreadRequested') {
      return yield* Effect.die('Missing request')
    }

    if (notification) {
      yield* store.appendBatch(source, [
        { _tag: 'RunEnded', runId },
        {
          _tag: 'ThreadRequestClosed',
          request,
          targetRun: RunId.make('other'),
          status: 'completed',
          answer: 'Private.',
        },
      ])
    }

    const services = deliveryServices(
      loop,
      store,
      stage === 'Queue' ? allow(false) : Effect.void,
      revoke,
    )

    const delivery = trackRequest(source, project, intent, true)
    const { reconcile } = makeRequestDelivery(store, policy, services)

    if (!(yield* reconcile(delivery))) {
      yield* reconcile(delivery)
    }

    const events = yield* store.read(notification ? source : target)

    return {
      calls: provider.requests.length,
      inputs: events
        .filter(
          (event) =>
            event._tag === 'InputQueued' ||
            event._tag === 'InputAccepted' ||
            event._tag === 'InputWithdrawn',
        )
        .map((event) => event._tag),
    }
  })

  return yield* loopScenario(provider.layer, [], program, database)
})

test('revocation before the first agent write blocks queueing', () =>
  run(
    Effect.gen(function* () {
      expect(yield* attemptDelivery('Queue')).toEqual({ calls: 0, inputs: [] })
    }),
  ))

test('revocation after queueing withdraws the request before acceptance', () =>
  run(
    Effect.gen(function* () {
      expect(yield* attemptDelivery('Accept')).toEqual({
        calls: 0,
        inputs: ['InputQueued', 'InputWithdrawn'],
      })
    }),
  ))

test('turning collaboration off before notification acceptance keeps the saved answer out of the model', () =>
  run(
    Effect.gen(function* () {
      expect(yield* attemptDelivery('Notify')).toEqual({
        calls: 0,
        inputs: ['InputQueued', 'InputWithdrawn'],
      })
    }),
  ))

test('archiving the recipient before notification acceptance keeps the saved answer out of the model', () =>
  run(
    Effect.gen(function* () {
      expect(yield* attemptDelivery('Archive')).toEqual({
        calls: 0,
        inputs: ['InputQueued', 'InputWithdrawn'],
      })
    }),
  ))

test('archiving one recipient during delivery withholds only its answer from the shared wake', () =>
  run(
    Effect.gen(function* () {
      const { database, source, target, policy, project } = yield* projectPair
      const gone = yield* createThread(database, project)
      const provider = scriptedProvider([stop])
      const archived = yield* Effect.cached(archive(database, gone))

      const program = Effect.gen(function* () {
        const store = yield* ThreadStore

        const saved = yield* store.appendBatch(source, [
          sent(runId, target, 'api'),
          sent(runId, gone, 'web'),
          ended(runId),
          ...['api', 'web'].map((name) => ({
            _tag: 'ThreadRequestClosed' as const,
            request: InputId.make(name),
            targetRun: RunId.make('other'),
            status: 'completed' as const,
            answer: 'Private.',
          })),
        ])

        const services = deliveryServices(yield* AgentLoop, store, archived, Effect.void)

        const active = new Map(
          tagged(saved, 'ThreadRequested').map((intent) => [
            intent.request,
            trackRequest(source, project, intent, true),
          ]),
        )

        const { reconcile } = makeRequestDelivery(store, policy, services, active)

        for (const delivery of active.values()) {
          if (!(yield* reconcile(delivery))) {
            yield* reconcile(delivery)
          }
        }

        return yield* store.read(source)
      })

      const events = yield* loopScenario(provider.layer, [], program, database)

      expect(tagged(events, 'ThreadNotificationSkipped')).toEqual([])
      expect(provider.requests).toHaveLength(1)
      expect(new Set(tagged(events, 'InputAccepted').map(({ runId }) => runId)).size).toBe(1)

      expect(
        tagged(events, 'InputQueued').map(({ inputId, text }) => [
          inputId,
          text.includes('Private.'),
        ]),
      ).toEqual([
        [InputId.make('outcome:api'), true],
        [InputId.make('outcome:web'), false],
      ])
    }),
  ))
