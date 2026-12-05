import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import { activeRun, recoverCells, recoveryEvents } from './thread-projections.ts'
import { ThreadStore } from './thread-store.ts'

export const recoverRun = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
) =>
  Effect.forEach([...recoveryEvents(events), ...recoverCells(events)], (event) =>
    store.append(threadId, event),
  )

export const cancelSavedRun = (threadId: ThreadId, runId: RunId) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const events = yield* store.read(threadId)

    if (Option.getOrUndefined(activeRun(events)) !== runId) {
      return
    }

    yield* recoverRun(store, threadId, events)

    yield* store.append(threadId, { _tag: 'RunCancelled', runId })
  })
