import type { AgentLoop } from '@harness/agent-loop/agent-loop'
import { exclusiveAgentRun, inputRun } from '@harness/agent-loop/run-cancellation'
import type { AgentRequester } from '@harness/agent-loop/run-cancellation'
import { pendingThreadWaits, threadWaitReady } from '@harness/agent-loop/thread-coordination'
import { isAgentInputDenied, AgentInputGuard, matchInput } from '@harness/agent-loop/thread-input'
import type { CoordinationGuard } from '@harness/agent-loop/thread-input'
import {
  hasQueuedUserInput,
  pendingInput,
  submittedInput,
} from '@harness/agent-loop/thread-projections'
import {
  projectOpenTasks,
  projectPendingQuestion,
  projectThreadRun,
} from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadOrigin } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Option } from 'effect'

import { readOnly } from './workspace-unavailable.ts'

type Authorization = Effect.Effect<void | CoordinationGuard, WorkspaceError>

export type AgentWake = 'Pending' | { readonly readyRun: RunId }

export type AgentDelivery = {
  readonly submitAgent: (
    id: ThreadId,
    inputId: InputId,
    text: string,
    origin: ThreadOrigin,
    authorize: Authorization,
  ) => Effect.Effect<void, WorkspaceError>
  readonly resumeAgent: (id: ThreadId, wake?: AgentWake) => Effect.Effect<void, WorkspaceError>
  readonly resumeAcceptedAgent: (
    id: ThreadId,
    inputId: InputId,
    authorize: Authorization,
  ) => Effect.Effect<void, WorkspaceError>
  readonly agentBusy: (id: ThreadId) => boolean
  readonly cancelAgent: (
    id: ThreadId,
    inputId: InputId,
    requester?: AgentRequester,
  ) => Effect.Effect<'unchanged' | 'withdrawn' | 'cancelled', WorkspaceError>
}

export const readOnlyDelivery: AgentDelivery = {
  submitAgent: readOnly,
  resumeAgent: readOnly,
  resumeAcceptedAgent: readOnly,
  agentBusy: () => false,
  cancelAgent: readOnly,
}

type Delivery = { readonly text: string; readonly origin: ThreadOrigin }

export type AgentAttempt = {
  readonly _tag: 'Agent'
  readonly id: ThreadId
  readonly inputId: InputId
  readonly delivery: Delivery | 'Recover'
  readonly authorize: Authorization
  readonly started: Deferred.Deferred<void, WorkspaceError>
}

export const makeAgentSubmissions = (
  busy: (id: ThreadId) => boolean,
  schedule: (attempt: AgentAttempt) => Effect.Effect<void>,
): Required<Pick<AgentDelivery, 'submitAgent' | 'resumeAcceptedAgent'>> => {
  const start = (
    id: ThreadId,
    inputId: InputId,
    delivery: AgentAttempt['delivery'],
    authorize: Authorization,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (busy(id)) {
          if (delivery === 'Recover') {
            return
          }

          return yield* new WorkspaceError({ reason: 'Busy' })
        }

        const started = Deferred.makeUnsafe<void, WorkspaceError>()

        yield* schedule({ _tag: 'Agent', id, inputId, delivery, authorize, started })

        yield* restore(Deferred.await(started))
      }),
    )

  return {
    submitAgent: (id, inputId, text, origin, authorize) =>
      start(id, inputId, { text, origin }, authorize),
    resumeAcceptedAgent: (id, inputId, authorize) => start(id, inputId, 'Recover', authorize),
  }
}

export const waitingForAgent = (
  events: ReadonlyArray<ThreadEvent>,
  wake: AgentWake = 'Pending',
) => {
  const { runId, failure } = projectThreadRun(events)

  return (
    runId !== undefined &&
    !failure &&
    !projectPendingQuestion(events, runId) &&
    !hasQueuedUserInput(events) &&
    (wake === 'Pending'
      ? pendingThreadWaits(events).some((wait) => wait.runId === runId)
      : wake.readyRun === runId && threadWaitReady(events, runId))
  )
}

export const pauseFailedWait = (
  database: string,
  id: ThreadId,
  error: WorkspaceError,
  wake: AgentWake,
) =>
  Effect.flatMap(ThreadStore, (store) =>
    Effect.gen(function* () {
      const history = yield* store.read(id)
      const { runId } = projectThreadRun(history)

      if (!runId || !waitingForAgent(history, wake)) {
        return
      }

      const model = error.reason === 'ModelUnavailable' || error.reason === 'InvalidSettings'

      yield* store.append(id, {
        _tag: 'RunPaused',
        runId,
        reason: model ? 'ProviderUnavailable' : 'InvalidRequest',
        message: model
          ? 'The model for this thread is unavailable. Check the thread settings before continuing.'
          : 'Could not resume the waiting thread. Check its working directory before continuing (' +
            error.reason +
            ').',
      })
    }),
  ).pipe(Effect.provide(ThreadStore.sqlite(database)))

const recoveryStops = new Set<ThreadEvent['_tag']>([
  'QuestionAsked',
  'RunPaused',
  'RunEnded',
  'RunCancelled',
  'ProviderAccountChanged',
])

const recoverable = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) => {
  const input = submittedInput(events, inputId)
  const { runId } = projectThreadRun(events)

  if (!runId || input?._tag !== 'InputQueued' || !(input.origin ?? input.background)) {
    return false
  }

  return (
    exclusiveAgentRun(events, inputId, runId) &&
    !hasQueuedUserInput(events) &&
    !events.some(
      (event) => 'runId' in event && event.runId === runId && recoveryStops.has(event._tag),
    ) &&
    projectOpenTasks(events, runId).length === 0 &&
    pendingThreadWaits(events).length === 0
  )
}

const deliveryState = (
  events: ReadonlyArray<ThreadEvent>,
  inputId: InputId,
  { text, origin }: Delivery,
) => {
  const prior = submittedInput(events, inputId)

  if (prior) {
    if (!matchInput(prior, { text, origin, attachmentIds: [], mentions: [] })) {
      return 'InvalidInput'
    }

    if (Option.isSome(inputRun(events, inputId))) {
      return 'Accepted'
    }

    if (!pendingInput(events).some((entry) => entry.inputId === inputId)) {
      return 'InvalidInput'
    }
  }

  return hasQueuedUserInput(events) ? 'Busy' : 'Ready'
}

export const prepareAgentDelivery = Effect.fnUntraced(function* (
  events: ReadonlyArray<ThreadEvent>,
  attempt: AgentAttempt,
) {
  if (attempt.delivery === 'Recover') {
    if (recoverable(events, attempt.inputId)) {
      return true
    }

    yield* Deferred.succeed(attempt.started, undefined)

    return false
  }

  if (projectThreadRun(events).runId !== undefined) {
    return yield* new WorkspaceError({ reason: 'Busy' })
  }

  const state = deliveryState(events, attempt.inputId, attempt.delivery)

  if (state === 'InvalidInput' || state === 'Busy') {
    return yield* new WorkspaceError({ reason: state })
  }

  if (state === 'Accepted') {
    yield* attempt.authorize

    yield* Deferred.succeed(attempt.started, undefined)

    return false
  }

  return true
})

export const deliverAgent = Effect.fnUntraced(function* (
  loop: AgentLoop['Service'],
  { id, delivery, inputId, started, authorize }: AgentAttempt,
) {
  if (delivery === 'Recover') {
    yield* authorize

    yield* Deferred.succeed(started, undefined)

    return yield* loop.run(id, 'NonAgent')
  }

  const guard = yield* authorize.pipe(
    Effect.tapError((error) =>
      error.reason === 'Unauthorized' ? loop.withdrawInput(id, inputId) : Effect.void,
    ),
  )

  yield* loop
    .submit(id, delivery.text, 'FollowUp', inputId, [], undefined, undefined, [], delivery.origin)
    .pipe(
      Effect.andThen(loop.run(id, { agent: inputId })),
      Effect.provideService(AgentInputGuard, guard ? { inputId, guard } : undefined),
      Effect.catchIf(isAgentInputDenied, () =>
        Effect.andThen(
          loop.withdrawInput(id, inputId),
          new WorkspaceError({ reason: 'Unauthorized' }),
        ),
      ),
    )

  if (!Deferred.isDoneUnsafe(started)) {
    return yield* new WorkspaceError({ reason: 'Busy' })
  }
})
