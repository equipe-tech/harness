import type { AgentLoop } from '@harness/agent-loop/agent-loop'
import {
  boardContinuation,
  pauseBoardWake,
  privateUserInput,
} from '@harness/agent-loop/run-authority'
import {
  exclusiveAgentRun,
  inputRun,
  recordRunCancellation,
} from '@harness/agent-loop/run-cancellation'
import type { AgentRequester } from '@harness/agent-loop/run-cancellation'
import {
  pendingBoardWait,
  pendingThreadWaits,
  threadWaitReady,
  unreadBoardWake as unreadWake,
} from '@harness/agent-loop/thread-coordination'
import { isAgentInputDenied, AgentInputGuard, matchInput } from '@harness/agent-loop/thread-input'
import type { CoordinationGuard } from '@harness/agent-loop/thread-input'
import type { NoticeReceipt, ThreadNotice } from '@harness/agent-loop/thread-notices'
import {
  hasQueuedUserInput,
  isQueuedInput,
  pendingInput,
  waitsForNewInput,
  submittedInput,
} from '@harness/agent-loop/thread-projections'
import {
  projectOpenTasks,
  projectPendingQuestion,
  projectThreadRun,
  runLifecycleTags,
} from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Deferred, Effect, Option } from 'effect'

import { readOnly } from './workspace-unavailable.ts'

type Authorization = Effect.Effect<void | CoordinationGuard, WorkspaceError>

type QueuedInput = Extract<ThreadEventData, { _tag: 'InputQueued' }>

export type AgentInput = Pick<QueuedInput, 'inputId' | 'text' | 'mayCoordinate'> &
  Required<Pick<QueuedInput, 'origin'>>

export type AgentWake =
  | 'Pending'
  | { readonly readyRun: RunId }
  | {
      readonly board: RunId
      readonly toolCallId: ToolCallId
      readonly phase?: 'Consumed' | 'Takeover'
      readonly busy?: () => void
    }

export type AgentDelivery = {
  readonly submitAgent: (
    id: ThreadId,
    inputs: Arr.NonEmptyReadonlyArray<AgentInput>,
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

export type NoticeDelivery = {
  readonly queueNotice: (
    id: ThreadId,
    notice: ThreadNotice,
    guard: CoordinationGuard,
  ) => Effect.Effect<NoticeReceipt, WorkspaceError>
}

export const readOnlyDelivery: AgentDelivery & NoticeDelivery = {
  submitAgent: readOnly,
  resumeAgent: readOnly,
  resumeAcceptedAgent: readOnly,
  agentBusy: () => false,
  cancelAgent: readOnly,
  queueNotice: readOnly,
}

export type AgentAttempt = {
  readonly _tag: 'Agent'
  readonly id: ThreadId
  readonly inputId: InputId
  readonly delivery: Arr.NonEmptyReadonlyArray<AgentInput> | 'Recover'
  readonly authorize: Authorization
  readonly started: Deferred.Deferred<void, WorkspaceError>
}

export const makeAgentSubmissions = (
  busy: (id: ThreadId) => boolean,
  schedule: (attempt: AgentAttempt) => Effect.Effect<void>,
): Pick<AgentDelivery, 'submitAgent' | 'resumeAcceptedAgent'> => {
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
    submitAgent: (id, inputs, authorize) =>
      start(id, Arr.headNonEmpty(inputs).inputId, inputs, authorize),
    resumeAcceptedAgent: (id, inputId, authorize) => start(id, inputId, 'Recover', authorize),
  }
}

export const makeAgentWake =
  (
    held: (id: ThreadId) => Effect.Effect<boolean>,
    busy: (id: ThreadId) => boolean,
    paused: (id: ThreadId) => boolean,
    start: (id: ThreadId, wake: AgentWake) => Effect.Effect<void, WorkspaceError>,
  ): AgentDelivery['resumeAgent'] =>
  (id, wake = 'Pending') =>
    Effect.flatMap(held(id), (waiting) => {
      if (waiting || paused(id)) {
        return Effect.void
      }

      if (busy(id)) {
        if (typeof wake === 'object' && 'board' in wake) {
          wake.busy?.()
        }

        return Effect.void
      }

      return start(id, wake)
    })

export const waitingForAgent = (
  events: ReadonlyArray<ThreadEvent>,
  wake: AgentWake = 'Pending',
) => {
  const { runId, failure } = projectThreadRun(events)

  if (!runId || failure || projectPendingQuestion(events, runId)) {
    return false
  }

  return matchesWake(events, runId, wake)
}

const boardWake = (wake: AgentWake) =>
  typeof wake === 'object' && 'board' in wake ? wake : undefined

const matchesWake = (events: ReadonlyArray<ThreadEvent>, runId: RunId, wake: AgentWake) => {
  const board = boardWake(wake)

  if (board?.phase === 'Consumed' && pendingInput(events).length) {
    return boardContinuation(events, runId) !== undefined && matchesSignal(events, runId, wake)
  }

  if (hasQueuedUserInput(events)) {
    return board?.phase === 'Takeover' && acceptsTakeover(events, runId, board)
  }

  return matchesSignal(events, runId, wake)
}

const acceptsTakeover = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  wake: Extract<AgentWake, { board: RunId }>,
) =>
  wake.board === runId &&
  pendingInput(events).some(privateUserInput) &&
  (pendingBoardWait(events)?.toolCallId === wake.toolCallId ||
    unreadWake(events, runId, wake.toolCallId))

const matchesSignal = (events: ReadonlyArray<ThreadEvent>, runId: RunId, wake: AgentWake) => {
  if (wake === 'Pending') {
    return pendingThreadWaits(events).some((wait) => wait.runId === runId)
  }

  if ('board' in wake) {
    if (wake.phase === 'Consumed') {
      return wake.board === runId && unreadWake(events, runId, wake.toolCallId)
    }

    const wait = pendingBoardWait(events)

    return wake.board === runId && wait?.runId === runId && wait.toolCallId === wake.toolCallId
  }

  return wake.readyRun === runId && threadWaitReady(events, runId)
}

export const waitFailure = (
  runId: RunId,
  error: WorkspaceError,
): Extract<ThreadEventData, { _tag: 'RunPaused' }> => {
  const model = error.reason === 'ModelUnavailable' || error.reason === 'InvalidSettings'

  return {
    _tag: 'RunPaused',
    runId,
    reason: model ? 'ProviderUnavailable' : 'InvalidRequest',
    message: model
      ? 'The model for this thread is unavailable. Check the thread settings before continuing.'
      : 'Could not resume the waiting thread. Check its working directory before continuing (' +
        error.reason +
        ').',
  }
}

export const pauseFailedWait = (
  database: string,
  id: ThreadId,
  error: WorkspaceError,
  wake: AgentWake,
  onCancelled: () => void,
) =>
  Effect.flatMap(ThreadStore, (store) =>
    Effect.gen(function* () {
      const history = yield* store.read(id)
      const { runId } = projectThreadRun(history)

      if (!runId || !waitingForAgent(history, wake)) {
        return
      }

      const board = boardWake(wake)

      if (board?.phase === 'Takeover') {
        return yield* recordRunCancellation(store, id, runId, history).pipe(
          Effect.tap((saved) => (Option.isSome(saved) ? Effect.sync(onCancelled) : Effect.void)),
          Effect.asVoid,
          Effect.uninterruptible,
        )
      }

      const pause = waitFailure(runId, error)

      if (board?.phase === 'Consumed') {
        yield* pauseBoardWake(store, id, history, pause)

        return
      }

      const parked = board ? pendingBoardWait(history) : undefined

      if (parked) {
        yield* store.appendBatch(
          id,
          [
            {
              _tag: 'ToolCallFinished',
              runId,
              toolCallId: parked.toolCallId,
              outcome: { _tag: 'Cancelled' },
            },
            pause,
          ],
          undefined,
          {
            threadId: id,
            after: parked.sequence,
            tags: [...runLifecycleTags, 'InputQueued', 'ToolCallFinished'],
          },
        )
      } else {
        yield* store.append(id, pause)
      }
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
    noPendingCalls(events, runId) &&
    !unreadWake(events, runId) &&
    exclusiveAgentRun(events, inputId, runId) &&
    !hasQueuedUserInput(events) &&
    !events.some(
      (event) => 'runId' in event && event.runId === runId && recoveryStops.has(event._tag),
    )
  )
}

const noPendingCalls = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  !pendingBoardWait(events) &&
  projectOpenTasks(events, runId).length === 0 &&
  pendingThreadWaits(events).length === 0

const followsBackground = ({ origin, inputId }: AgentInput) =>
  origin.invitation !== undefined && origin.request !== inputId

const deliveryState = (
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  input: AgentInput,
  wakes: boolean,
) => {
  const { inputId, text, origin } = input
  const prior = submittedInput(events, inputId)
  const continuation = followsBackground(input)

  if (continuation && !prior) {
    return 'InvalidInput'
  }

  if (prior) {
    if (
      !matchInput(threadId, prior, { text, origin, continuation, attachmentIds: [], mentions: [] })
    ) {
      return 'InvalidInput'
    }

    if (Option.isSome(inputRun(events, inputId))) {
      return 'Accepted'
    }

    if (!isQueuedInput(events, inputId)) {
      return 'InvalidInput'
    }
  }

  return hasQueuedUserInput(events) || (origin.kind === 'Outcome' && !wakes) ? 'Busy' : 'Ready'
}

const sharedState = (
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  delivery: Arr.NonEmptyReadonlyArray<AgentInput>,
  wakes: boolean,
) => {
  const [first, ...joined] = delivery
  const own = deliveryState(threadId, events, first, wakes)

  if (own !== 'Ready') {
    return own
  }

  const held =
    waitsForNewInput(events) && delivery.every(({ inputId }) => isQueuedInput(events, inputId))

  return held || joined.some((input) => deliveryState(threadId, events, input, wakes) !== 'Ready')
    ? 'Busy'
    : 'Ready'
}

export const prepareAgentDelivery = Effect.fnUntraced(function* (
  events: ReadonlyArray<ThreadEvent>,
  attempt: AgentAttempt,
  wakes: boolean,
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

  const state = sharedState(attempt.id, events, attempt.delivery, wakes)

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

export const wakesOnSavedOutcome = (database: string, { id, delivery }: AgentAttempt) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const awaited = yield* store.awaitedRequests(id)

    return (
      delivery !== 'Recover' &&
      delivery.every(({ origin }) => origin.kind !== 'Outcome' || awaited.has(origin.request)) &&
      (yield* store.wakesOnOutcome(id))
    )
  }).pipe(Effect.provide(ThreadStore.sqlite(database)))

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

  const inputIds = delivery.map((input) => input.inputId)

  const requests = delivery.filter(({ origin }) => origin.kind === 'Request')

  const submit = ({ inputId, text, origin, mayCoordinate }: AgentInput) =>
    origin.invitation && origin.request !== inputId
      ? Effect.succeed(inputId)
      : loop.submit(
          id,
          text,
          'FollowUp',
          inputId,
          [],
          undefined,
          undefined,
          [],
          origin,
          mayCoordinate,
        )

  yield* Effect.forEach(delivery, submit, { discard: true }).pipe(
    Effect.andThen(loop.run(id, { agent: inputIds })),
    Effect.provideService(AgentInputGuard, guard ? { inputIds, guard } : undefined),
    Effect.catchIf(isAgentInputDenied, () =>
      Effect.andThen(
        Effect.forEach(requests, (denied) => loop.withdrawInput(id, denied.inputId), {
          discard: true,
        }),
        new WorkspaceError({ reason: 'Unauthorized' }),
      ),
    ),
  )

  if (!Deferred.isDoneUnsafe(started)) {
    return yield* new WorkspaceError({ reason: 'Busy' })
  }
})
