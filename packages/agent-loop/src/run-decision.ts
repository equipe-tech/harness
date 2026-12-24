import type { RunId } from '@harness/contracts/ids'
import type { ResponseDecision, ThreadEvent } from '@harness/contracts/thread-event'

import { taskContinuation } from './task-delegation.ts'
import { pendingInput, replayDecision } from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import { projectPendingQuestion } from './thread-status.ts'

type History = ReadonlyArray<ThreadEvent>

type Input = ReadonlyArray<PendingInput>

export type ActiveDecision =
  | { readonly _tag: 'Continue'; readonly runId: RunId; readonly input: Input }
  | {
      readonly _tag: 'End' | 'OutputLimitReached'
      readonly runId: RunId
      readonly followUp: boolean
    }

type Fresh = { readonly _tag: 'Idle' } | { readonly _tag: 'Start'; readonly input: Input }

type Active = ActiveDecision | { readonly _tag: 'Park'; readonly runId: RunId }

export const nextRun = (history: History): Fresh => {
  const pending = pendingInput(history)
  const [first] = pending

  if (!first) {
    return { _tag: 'Idle' }
  }

  const input = pending.filter((entry) => entry.delivery === 'Interrupt' || entry === first)

  return { _tag: 'Start', input }
}

export const advanceRun = (
  history: History,
  runId: RunId,
  decision: ResponseDecision,
): ActiveDecision => {
  const pending = pendingInput(history)
  const input = pending.filter(({ delivery }) => delivery === 'Interrupt')

  return input.length > 0 || decision === 'Continue'
    ? { _tag: 'Continue', runId, input }
    : { _tag: decision, runId, followUp: pending.length > 0 }
}

const hasAcceptedRun = (history: History, runId: RunId) => {
  const boundary = history.findLast(
    (event) =>
      event._tag === 'InputAccepted' || event._tag === 'RunEnded' || event._tag === 'RunCancelled',
  )

  return boundary?._tag === 'InputAccepted' && boundary.runId === runId
}

export const resumeRun = (
  history: History,
  runId: RunId | undefined,
  failed: boolean,
): Fresh | Active => {
  if (runId === undefined) {
    return nextRun(history)
  }

  const tasks = taskContinuation(history)

  if (projectPendingQuestion(history, runId) || (tasks === 'Waiting' && !failed)) {
    return { _tag: 'Park', runId }
  }

  if (!hasAcceptedRun(history, runId)) {
    return nextRun(history)
  }

  return advanceRun(history, runId, tasks === 'Idle' ? replayDecision(history, runId) : 'Continue')
}
