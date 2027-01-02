import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { RunFailure, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Array as Arr, Effect } from 'effect'

import { closeOpenTasks } from './task-delegation.ts'
import type { ThreadStore } from './thread-store.ts'

export const recordRunEnd = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  history: ReadonlyArray<ThreadEvent>,
  failure?: RunFailure,
  before: ReadonlyArray<ThreadEventData> = [],
  after: ReadonlyArray<ThreadEventData> = [],
) {
  const closing = [...before, ...closeOpenTasks(history, runId)]

  if (failure) {
    return yield* store.appendBatch(threadId, [
      ...closing,
      { _tag: 'RunEnded', runId, failure },
      ...after,
    ])
  }

  while (true) {
    const rows = yield* store.backgroundWaits(threadId)
    const waits = rows.map((wait) => ({ id: wait.id, runId: wait.runId }))

    if (!Arr.isReadonlyArrayNonEmpty(waits)) {
      return yield* store.appendBatch(threadId, [...closing, { _tag: 'RunEnded', runId }, ...after])
    }

    const saved = yield* store.appendBatch(
      threadId,
      [...closing, { _tag: 'RunEnded', runId, waits }, ...after],
      undefined,
      { threadId, waits: waits.map(({ id }) => id) },
    )

    if (saved.length > 0) {
      return saved
    }
  }
})
