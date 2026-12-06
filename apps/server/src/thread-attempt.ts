import { sameAttachmentIds } from '@harness/agent-loop/thread-input'
import { submittedInput } from '@harness/agent-loop/thread-projections'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect } from 'effect'
import type { Cause } from 'effect'

export type Attempt =
  | {
      readonly _tag: 'Input'
      readonly request: SubmitThreadInput
      readonly account: string | undefined
      readonly accepted: Deferred.Deferred<InputId, WorkspaceError>
    }
  | { readonly _tag: 'Continuation'; readonly id: ThreadId }

export const threadOf = (attempt: Attempt) =>
  attempt._tag === 'Input' ? attempt.request.id : attempt.id

export const isAnswered = (attempt: Attempt) =>
  attempt._tag === 'Input' ? Deferred.isDone(attempt.accepted) : Effect.succeed(true)

export const reject = (attempt: Attempt, error: WorkspaceError) =>
  attempt._tag === 'Input' ? Deferred.fail(attempt.accepted, error) : Effect.succeed(false)

export const rejection = (cause: Cause.Cause<unknown>) => {
  const error = cause.reasons.find((reason) => reason._tag === 'Fail')?.error

  if (error instanceof WorkspaceError) {
    return error
  }

  const busy =
    typeof error === 'object' &&
    error !== null &&
    '_tag' in error &&
    error._tag === 'ThreadLockError' &&
    'reason' in error &&
    error.reason === 'Busy'

  return new WorkspaceError({ reason: busy ? 'Busy' : 'Unavailable' })
}

const cancelledAfter = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) => {
  const receipt = submittedInput(events, inputId)

  return (
    receipt !== undefined &&
    events.some((event) => event._tag === 'RunCancelled' && event.sequence > receipt.sequence)
  )
}

export const joinAttempt = (current: Attempt, request: SubmitThreadInput) => {
  if (current._tag !== 'Input' || current.request.inputId !== request.inputId) {
    return Effect.fail(new WorkspaceError({ reason: 'Busy' }))
  }

  return current.request.text === request.text &&
    sameAttachmentIds(current.request.attachmentIds, request.attachmentIds)
    ? Deferred.await(current.accepted)
    : Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))
}

export const cancelledBy = (attempt: Attempt, events: ReadonlyArray<ThreadEvent>) =>
  attempt._tag === 'Input' && cancelledAfter(events, attempt.request.inputId)
