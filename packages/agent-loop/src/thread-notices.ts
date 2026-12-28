import type { NoticeId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import type { CoordinationGuard } from './coordination-append.ts'
import { operationalState } from './history-lineage.ts'
import { noticeDraft } from './operational-state.ts'
import type { QueuedNotice } from './operational-state.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'

export type ThreadNotice = {
  readonly notice: NoticeId
  readonly source: ThreadId
  readonly text: string
}

export type NoticeReceipt = 'queued' | 'repeated' | 'full' | 'refused'

export const unreadLimit = 32

export const unreadNotices = (events: ReadonlyArray<ThreadEvent>): ReadonlyArray<QueuedNotice> => {
  const state = operationalState(events)

  if (state) {
    return Array.from(state.notices.values())
  }

  const notices = noticeDraft()

  events.forEach(notices.advance)

  return Array.from(notices.read().values())
}

export const readNotices = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  history: ReadonlyArray<ThreadEvent>,
): Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError> => {
  const unread = unreadNotices(history)

  return unread.length === 0
    ? Effect.succeed([])
    : store.appendBatch(
        threadId,
        unread.map(({ notice, source, text, recordedAt: sentAt }) => ({
          _tag: 'ThreadNoticeRead',
          runId,
          notice,
          source,
          text,
          sentAt,
        })),
        undefined,
        { coordination: { source: threadId } },
      )
}

export const commitNotice = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  notice: ThreadNotice,
  guard: CoordinationGuard,
) {
  const events = yield* store.readForRun(threadId)

  if (
    events.some((event) => event._tag === 'ThreadNoticeQueued' && event.notice === notice.notice)
  ) {
    return 'repeated' satisfies NoticeReceipt
  }

  if (unreadNotices(events).length >= unreadLimit) {
    return 'full' satisfies NoticeReceipt
  }

  const saved = yield* store.appendBatch(
    threadId,
    [{ _tag: 'ThreadNoticeQueued', ...notice }],
    undefined,
    guard,
  )

  return (saved.length > 0 ? 'queued' : 'refused') satisfies NoticeReceipt
})
