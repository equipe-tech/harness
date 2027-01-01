import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Result } from 'effect'

import type { AppendGuard } from './database-protocol.ts'
import { appendHistory } from './history-lineage.ts'
import { runMayCoordinate } from './run-authority.ts'
import { isInvitationWait, threadWaitReplies } from './thread-coordination.ts'
import type { ThreadCoordination } from './thread-coordination.ts'
import { pendingInput } from './thread-projections.ts'
import { waitsForRun } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'
import { settleToolCall } from './tool-pipeline.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import type { ToolCallIdentity } from './tool-registry.ts'

export const cancelThreadWaits = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
): ReadonlyArray<ThreadEventData> =>
  waitsForRun(events, runId).map(({ toolCallId }) => ({
    _tag: 'ToolCallFinished',
    runId,
    toolCallId,
    outcome: { _tag: 'Cancelled' },
  }))

const finishWait = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  identity: ToolCallIdentity,
  project: ToolOutcomeProjection,
  service: ThreadCoordination['Service'] | undefined,
  request: string,
) {
  const result = yield* Effect.result(threadWaitReplies(service, identity, request))

  const append = (reply: ToolOutcome, guard?: AppendGuard) =>
    settleToolCall(store, project, identity, reply, [], guard)

  if (Result.isFailure(result)) {
    return yield* append({ _tag: 'Failed', message: result.failure.message })
  }

  if (!result.success) {
    return []
  }

  const { content, guard } = result.success
  const saved = yield* append({ _tag: 'Completed', content }, guard)

  if (saved.length > 0) {
    return saved
  }

  return yield* append({ _tag: 'Failed', message: 'Thread request is no longer available.' })
})

export const collectThreadWaits = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  history: ReadonlyArray<ThreadEvent>,
  project: ToolOutcomeProjection,
  coordination: ThreadCoordination['Service'] | undefined,
) {
  const waits = waitsForRun(history)
  const [first] = waits

  if (!first) {
    return history
  }

  if (pendingInput(history).some(({ delivery }) => delivery === 'Interrupt')) {
    const cancelled = yield* store.appendBatch(threadId, cancelThreadWaits(history, first.runId))

    return appendHistory(history, cancelled)
  }

  const saved: Array<ThreadEvent> = []

  for (const { runId, toolCallId, request } of waits) {
    const identity = { threadId, runId, toolCallId }

    if (isInvitationWait(history, request)) {
      saved.push(...(yield* settleToolCall(store, project, identity, { _tag: 'Cancelled' })))

      continue
    }

    const service = runMayCoordinate(history, runId) ? coordination : undefined

    saved.push(...(yield* finishWait(store, identity, project, service, request)))
  }

  return appendHistory(history, saved)
})
