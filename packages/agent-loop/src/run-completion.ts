import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import { decisionFailure, requiresStop } from './response-lifecycle.ts'
import { taskContinuation } from './task-delegation.ts'
import { pendingInput, replayDecision } from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import { projectPendingQuestion } from './thread-status.ts'

export type RunCompletion =
  | { readonly _tag: 'Request'; readonly input: ReadonlyArray<PendingInput> }
  | { readonly _tag: 'Wait' }
  | { readonly _tag: 'End'; readonly failure: ReturnType<typeof decisionFailure> }

const parkedForWorkers = (history: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const index = history.findLastIndex(
    (event) => 'responseId' in event && 'runId' in event && event.runId === runId,
  )

  const response = history[index]

  if (response?._tag !== 'ResponseEnded') {
    return false
  }

  return (
    response.decision !== 'Continue' ||
    history
      .slice(index + 1)
      .some(
        (event) =>
          (event._tag === 'TaskDelegated' || event._tag === 'WorkerMessaged') &&
          event.runId === runId,
      )
  )
}

export const completeRun = (
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  paused: boolean,
): RunCompletion => {
  if (projectPendingQuestion(history, runId) !== undefined) {
    return { _tag: 'Wait' }
  }

  const decision = replayDecision(history, runId)
  const tasks = requiresStop(decision) ? 'Idle' : taskContinuation(history)

  if (tasks === 'Waiting' && !paused && parkedForWorkers(history, runId)) {
    return { _tag: 'Wait' }
  }

  const input = pendingInput(history).filter(({ delivery }) => delivery === 'Interrupt')

  if (input.length > 0 || decision === 'Continue' || tasks !== 'Idle') {
    return { _tag: 'Request', input }
  }

  return { _tag: 'End', failure: decisionFailure(decision) }
}
