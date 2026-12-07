import { matchInput, sameAnswer, sameAttachmentIds } from '@harness/agent-loop/thread-input'
import { submittedInput } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Option } from 'effect'
import type { Cause } from 'effect'

export type Attempt =
  | {
      readonly _tag: 'Input'
      readonly request: SubmitThreadInput
      readonly account: string | undefined
      readonly accepted: Deferred.Deferred<InputId, WorkspaceError>
    }
  | {
      readonly _tag: 'Continuation'
      readonly id: ThreadId
      readonly started: Deferred.Deferred<void, WorkspaceError>
    }

export const threadOf = (attempt: Attempt) =>
  attempt._tag === 'Input' ? attempt.request.id : attempt.id

export const isAnswered = (attempt: Attempt) =>
  attempt._tag === 'Input' ? Deferred.isDone(attempt.accepted) : Deferred.isDone(attempt.started)

export const reject = (attempt: Attempt, error: WorkspaceError) =>
  attempt._tag === 'Input'
    ? Deferred.fail(attempt.accepted, error)
    : Deferred.fail(attempt.started, error)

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
    sameAttachmentIds(current.request.attachmentIds, request.attachmentIds) &&
    sameAnswer(current.request.answer, request.answer)
    ? Deferred.await(current.accepted)
    : Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))
}

export const cancelledBy = (attempt: Attempt, events: ReadonlyArray<ThreadEvent>) =>
  attempt._tag === 'Input' && cancelledAfter(events, attempt.request.inputId)

export const savedEvents = (database: string, id: ThreadId) =>
  Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
    Effect.provide(ThreadStore.sqlite(database)),
  )

export const savedReceipt = (database: string, request: SubmitThreadInput) =>
  Effect.gen(function* () {
    const events = yield* savedEvents(database, request.id).pipe(
      Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })),
    )

    const prior = submittedInput(events, request.inputId)

    if (prior === undefined) {
      return Option.none<{ readonly inputId: InputId; readonly resumesAnswer: boolean }>()
    }

    if (!matchInput(prior, request.text, request.attachmentIds ?? [], request.answer)) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    const last = events.at(-1)

    const resumesAnswer =
      prior._tag === 'QuestionAnswered' &&
      last?._tag === 'ToolCallFinished' &&
      last.sequence === prior.sequence + 1

    return Option.some({ inputId: prior.inputId, resumesAnswer })
  })
