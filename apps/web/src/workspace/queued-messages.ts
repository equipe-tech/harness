import type { InputId } from '@harness/contracts/ids'
import type { QueuePlace } from '@harness/contracts/queue-place'
import type { ThreadDetail, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'

import type { PartialThread } from './services/thread-frames.ts'
import type { ThreadDraft } from './thread-draft.ts'
import { isRunning } from './thread-summary.ts'
import { isUserMessage } from './turns.ts'

type UserMessage = Extract<TimelineEntry, { _tag: 'Message' }>

export type QueuedMessage = UserMessage & { readonly queue: QueuePlace }

const isQueuedMessage = (entry: TimelineEntry): entry is QueuedMessage =>
  isUserMessage(entry) && entry.queued === true && entry.queue !== undefined

export const queuedMessages = Function.memoize(
  (timeline: ThreadDetail['timeline']): ReadonlyArray<QueuedMessage> =>
    timeline
      .filter(isQueuedMessage)
      .toSorted(
        (left, right) =>
          left.queue.position - right.queue.position || left.sequence - right.sequence,
      ),
)

export const queuedMessage = ({ timeline }: Pick<ThreadDetail, 'timeline'>, item: InputId) =>
  queuedMessages(timeline).find(({ queue }) => queue.item === item)

export const withoutQueuedMessages = Function.memoize((thread: typeof PartialThread.Type) =>
  queuedMessages(thread.timeline).length === 0
    ? thread
    : { ...thread, timeline: thread.timeline.filter((entry) => !isQueuedMessage(entry)) },
)

export const queuesInput = (thread: ThreadDetail | undefined) =>
  thread?.queueHeld !== undefined &&
  isRunning(thread) &&
  thread.runId !== undefined &&
  thread.pendingQuestion === undefined

export const pendingQueued = ({ sending, outbox, submission }: ThreadDraft) =>
  (sending || outbox !== null) && submission?.input.delivery === 'FollowUp'

export const timelinePending = <P>(draft: ThreadDraft, pending: P) =>
  pendingQueued(draft) ? undefined : pending

export const queueMoves = (queue: ReadonlyArray<QueuedMessage>, index: number) => ({
  up: index > 0 ? queue[index - 1]?.queue.item : undefined,
  down: index < queue.length - 1 ? (queue[index + 2]?.queue.item ?? null) : undefined,
})
