import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { RunFailure, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Array as Arr, Effect } from 'effect'

import { closeOpenTasks } from './task-delegation.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'

const runEnd = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  failure?: RunFailure,
): Effect.Effect<ThreadEventData, ThreadStoreError> =>
  failure
    ? Effect.succeed({ _tag: 'RunEnded', runId, failure })
    : Effect.map(store.backgroundWaits(threadId), (rows) => {
        const waits = rows.map((wait) => ({ id: wait.id, runId: wait.runId }))

        return Arr.isReadonlyArrayNonEmpty(waits)
          ? { _tag: 'RunEnded', runId, waits }
          : { _tag: 'RunEnded', runId }
      })

export const recordRunEnd = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  history: ReadonlyArray<ThreadEvent>,
  failure?: RunFailure,
) =>
  Effect.flatMap(runEnd(store, threadId, runId, failure), (end) =>
    store.appendBatch(threadId, [...closeOpenTasks(history, runId), end]),
  )
