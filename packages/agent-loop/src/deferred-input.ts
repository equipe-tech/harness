import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { RoomId } from '@harness/contracts/room'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Data, Effect } from 'effect'

import { queuedInputs } from './thread-projections.ts'
import { projectPendingQuestion, projectThreadRun } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

export type DeferredInput = {
  readonly requestedAt: number
} & (
  | { readonly room: RoomId; readonly conversation?: never }
  | { readonly conversation: ThreadId; readonly room?: never }
)

export class DeferredInputRefused extends Data.TaggedError('DeferredInputRefused')<{
  readonly reason: 'QuestionOpen' | 'Stopped' | 'DeliveryChanged' | 'Busy' | 'InvalidInput'
}> {}

const participantReady = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  retry?: InputId,
) {
  return (
    projectThreadRun(events).runId === undefined &&
    queuedInputs(events).every(({ inputId }) => inputId === retry) &&
    (yield* store.backgroundWaits(threadId)).length === 0 &&
    (yield* store.awaitedRequests(threadId)).size === 0
  )
})

export const checkDeferredInput = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  { conversation, requestedAt }: DeferredInput,
  retry?: InputId,
) {
  if (conversation !== undefined && !(yield* participantReady(store, threadId, events, retry))) {
    return yield* new DeferredInputRefused({ reason: 'Busy' })
  }

  if (projectPendingQuestion(events) !== undefined) {
    return yield* new DeferredInputRefused({ reason: 'QuestionOpen' })
  }

  if (yield* store.stoppedSince(threadId, requestedAt)) {
    return yield* new DeferredInputRefused({ reason: 'Stopped' })
  }
})

export const deferredAppend = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  deferred: DeferredInput,
) {
  yield* checkDeferredInput(store, threadId, events, deferred)

  const { conversation, room, requestedAt } = deferred

  return (thread: ThreadId, event: Extract<ThreadEventData, { _tag: 'InputQueued' }>) => {
    const guard =
      conversation === undefined
        ? { room: { room, thread, inputId: event.inputId, requestedAt } }
        : { conversation, after: events.at(-1)?.sequence ?? 0 }

    const queued = conversation === undefined ? event : { ...event, conversation }

    return store.appendBatch(thread, [queued], undefined, guard).pipe(
      Effect.filterOrFail(
        (saved) => saved.length > 0,
        () => new DeferredInputRefused({ reason: 'DeliveryChanged' }),
      ),
    )
  }
})
