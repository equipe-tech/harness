import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Context, Effect, Option } from 'effect'

import { appendHistory } from './history-lineage.ts'
import { readRoomPosts } from './room-reading.ts'
import { parkedOnWorkers, taskContinuation } from './task-delegation.ts'
import { readNotices } from './thread-notices.ts'
import {
  openCommandSessions,
  recoverCells,
  recoveryEvents,
  replayDecision,
} from './thread-projections.ts'
import { projectPendingQuestion } from './thread-status.ts'
import { ThreadStoreError } from './thread-store-error.ts'
import type { ThreadStore } from './thread-store.ts'

export class CommandSessionClosureError extends ThreadStoreError {}

export class CommandSessionRecovery extends Context.Service<
  CommandSessionRecovery,
  (threadId: ThreadId, open: ReadonlyMap<number, RunId>) => Effect.Effect<boolean, ThreadStoreError>
>()('@harness/agent-loop/CommandSessionRecovery') {}

export const runStartReader = Effect.fnUntraced(function* (store: ThreadStore['Service']) {
  const recovery = yield* Effect.serviceOption(CommandSessionRecovery)

  if (Option.isNone(recovery)) {
    return store.readForRun
  }

  return Effect.fnUntraced(function* (threadId: ThreadId) {
    const events = yield* store.readForRun(threadId)
    const open = openCommandSessions(events)

    if (open.size === 0) {
      return events
    }

    const closed = yield* Effect.mapError(
      recovery.value(threadId, open),
      ({ operation, cause }) => new CommandSessionClosureError({ operation, cause }),
    )

    return closed ? yield* store.readForRun(threadId) : events
  })
})

export const recoverRun = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
) =>
  Effect.forEach([...recoveryEvents(events), ...recoverCells(events)], (event) =>
    store.append(threadId, event),
  )

const recoverDecision = (history: ReadonlyArray<ThreadEvent>, runId: RunId, paused: boolean) => {
  if (projectPendingQuestion(history, runId)) {
    return undefined
  }

  const tasks = taskContinuation(history)

  if (tasks === 'Waiting' && !paused) {
    return undefined
  }

  return tasks === 'Idle' ? replayDecision(history, runId) : 'Continue'
}

export const recoveredRun = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  history: ReadonlyArray<ThreadEvent>,
  paused: boolean,
) {
  const decision = recoverDecision(history, runId, paused)

  if (decision !== undefined || !parkedOnWorkers(history, runId)) {
    return { history, decision }
  }

  const notices = yield* readNotices(store, threadId, runId, history)
  const posts = yield* readRoomPosts(store, threadId, runId)

  return notices.length === 0 && posts.length === 0
    ? { history, decision }
    : { history: appendHistory(history, [...notices, ...posts]), decision: 'Continue' as const }
})
