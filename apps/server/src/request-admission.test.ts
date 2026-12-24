import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect } from 'effect'

import {
  loopScenario,
  scriptedProvider,
  stop,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { deliverAgent } from './agent-delivery.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import type { DeliveryServices } from './request-delivery.ts'
import { run } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { projectPair } from './thread-requests.fixture.ts'

const request = InputId.make('review')
const runId = RunId.make('sender')
const toolCallId = ToolCallId.make('join')

const attemptDelivery = Effect.fnUntraced(function* (
  stage: 'Queue' | 'Accept' | 'Notify' | 'Wait',
) {
  const { database, source, target, policy, project } = yield* projectPair

  yield* policy.set({ project, change: { _tag: 'Grant', field: 'results', checked: true } })

  const provider = scriptedProvider([stop])
  const notification = stage === 'Notify' || stage === 'Wait'

  const revoke = policy
    .set({
      project,
      change: notification
        ? { _tag: 'Grant', field: 'results', checked: false }
        : { _tag: 'Recipient', thread: target, checked: false },
    })
    .pipe(Effect.orDie)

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
      yield* store.append(source, {
        _tag: 'ThreadRequestClosed',
        request,
        targetRun: RunId.make('other'),
        status: 'completed',
        answer: 'Private.',
      })
    }

    const services: DeliveryServices = {
      changes: makeThreadChanges(),
      agentBusy: () => false,
      place: () => Effect.die('Unexpected placement'),
      cancelAgent: () => Effect.succeed('unchanged'),
      resumeAgent: () => Effect.die('Unexpected wake'),
      resumeAcceptedAgent: () => Effect.die('Unexpected recovery'),
      submitAgent: (id, inputId, text, origin, authorize) =>
        Effect.gen(function* () {
          if (stage === 'Wait') {
            yield* store
              .appendBatch(source, [
                {
                  _tag: 'ItemCompleted',
                  runId,
                  responseId: ResponseId.make('done'),
                  item: {
                    _tag: 'ToolCall',
                    toolCallId,
                    name: 'wait_thread',
                    arguments: { request },
                  },
                },
                { _tag: 'ToolCallStarted', runId, toolCallId },
                {
                  _tag: 'ToolCallFinished',
                  runId,
                  toolCallId,
                  outcome: {
                    _tag: 'Completed',
                    content: '{"request":"review","status":"completed"}',
                  },
                },
                { _tag: 'RunEnded', runId },
              ])
              .pipe(Effect.orDie)
          }

          const started = yield* Deferred.make<void, WorkspaceError>()

          yield* deliverAgent(
            {
              ...loop,
              submit: (...args) =>
                Effect.andThen(stage === 'Queue' ? revoke : Effect.void, loop.submit(...args)),
              run: (...args) =>
                Effect.andThen(stage === 'Wait' ? Effect.void : revoke, loop.run(...args)).pipe(
                  Effect.tap(() => Deferred.succeed(started, undefined)),
                ),
            },
            { _tag: 'Agent', id, inputId, delivery: { origin, text }, started, authorize },
          ).pipe(
            Effect.catch((error) =>
              error._tag === 'WorkspaceError' ? Effect.fail(error) : Effect.die(error),
            ),
          )
        }),
    }

    const delivery = trackRequest(source, project, intent, true)
    const { reconcile } = makeRequestDelivery(store, policy, services)

    yield* reconcile(delivery)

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

test('a wait that finishes during notification admission prevents a duplicate input', () =>
  run(
    Effect.gen(function* () {
      expect(yield* attemptDelivery('Wait')).toEqual({ calls: 0, inputs: [] })
    }),
  ))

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

test('revoking sharing before notification acceptance keeps the saved answer out of the model', () =>
  run(
    Effect.gen(function* () {
      expect(yield* attemptDelivery('Notify')).toEqual({
        calls: 0,
        inputs: ['InputQueued', 'InputWithdrawn'],
      })
    }),
  ))
