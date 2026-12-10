import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { matchInput, sameAnswer, sameAttachmentIds } from '@harness/agent-loop/thread-input'
import type { Submission } from '@harness/agent-loop/thread-input'
import { submittedInput } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import { sameMentions } from '@harness/contracts/mention'
import type { Mention } from '@harness/contracts/mention'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { readStoredThread } from '@harness/thread-runtime/thread-runtime'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Option } from 'effect'
import type { Cause, FileSystem } from 'effect'

import { resolveSkillMentions } from './skills.ts'
import { attachmentRejection } from './thread-attachments.ts'

export type Attempt =
  | {
      readonly _tag: 'Input'
      readonly request: SubmitThreadInput
      readonly account: string | undefined
      readonly mentions: ReadonlyArray<Mention> | undefined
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
    current.request.continuation === request.continuation &&
    sameAttachmentIds(current.request.attachmentIds, request.attachmentIds) &&
    sameMentions(current.request.mentions ?? [], request.mentions ?? []) &&
    sameAnswer(current.request.answer, request.answer)
    ? Deferred.await(current.accepted)
    : Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))
}

export const cancelledBy = (attempt: Attempt, events: ReadonlyArray<ThreadEvent>) =>
  attempt._tag === 'Input' && cancelledAfter(events, attempt.request.inputId)

export const storedThread = (database: string, id: ThreadId) =>
  readStoredThread(database, id).pipe(
    Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })),
  )

export const clientInputRejection = (
  thread: Option.Option<Pick<SavedThread, 'coordinator' | 'archivedAt'>>,
) => {
  if (Option.isNone(thread)) {
    return undefined
  }

  if (thread.value.coordinator !== null) {
    return new WorkspaceError({ reason: 'WorkerThread' })
  }

  return thread.value.archivedAt === null ? undefined : new WorkspaceError({ reason: 'Archived' })
}

const workerAccount = (
  database: string,
  thread: Pick<SavedThread, 'coordinator' | 'model'>,
  account: string | undefined,
) =>
  Effect.gen(function* () {
    if (account === undefined || thread.coordinator === null) {
      return account
    }

    const coordinator = yield* storedThread(database, thread.coordinator)
    const { models } = yield* ModelProvider
    const providerOf = (model: string) => models.find(({ id }) => id === model)?.provider

    return Option.isSome(coordinator) &&
      providerOf(coordinator.value.model) === providerOf(thread.model)
      ? account
      : undefined
  })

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

    const submission: Submission = {
      text: request.text,
      attachmentIds: request.attachmentIds ?? [],
      mentions: request.mentions ?? [],
      answer: request.answer,
      continuation: request.continuation,
    }

    if (!matchInput(prior, submission)) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    const last = events.at(-1)

    const resumesAnswer =
      prior._tag === 'QuestionAnswered' &&
      last?._tag === 'ToolCallFinished' &&
      last.sequence === prior.sequence + 1

    return Option.some({ inputId: prior.inputId, resumesAnswer })
  })

export const acceptedInput = (database: string, request: SubmitThreadInput) =>
  storedThread(database, request.id).pipe(
    Effect.flatMap((found) =>
      Option.isSome(found) && found.value.coordinator !== null
        ? Effect.fail(new WorkspaceError({ reason: 'WorkerThread' }))
        : savedReceipt(database, request),
    ),
    Effect.map(
      Option.flatMap((saved) => (saved.resumesAnswer ? Option.none() : Option.some(saved.inputId))),
    ),
  )

const invalidInput = () => Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))

const attemptMentions = (
  fs: FileSystem.FileSystem,
  home: string,
  thread: SavedThread,
  { request, mentions }: Extract<Attempt, { readonly _tag: 'Input' }>,
) =>
  mentions === undefined
    ? resolveSkillMentions(fs, thread.cwd, home, request.mentions ?? [])
    : Effect.succeed(mentions)

const submitInput = (
  loop: AgentLoop['Service'],
  request: SubmitThreadInput,
  {
    account,
    mentions,
  }: { readonly account: string | undefined; readonly mentions: ReadonlyArray<Mention> },
) =>
  (request.continuation === true
    ? loop.requestContinuation(request.id, request.inputId)
    : loop.submit(
        request.id,
        request.text,
        'Interrupt',
        request.inputId,
        request.attachmentIds,
        account,
        request.answer,
        mentions,
      )
  ).pipe(
    Effect.catchTags({
      InputIdConflict: invalidInput,
      AnswerRejected: invalidInput,
      InvalidMentions: invalidInput,
      ContinuationRejected: invalidInput,
      AttachmentError: (error) => Effect.fail(attachmentRejection(error)),
    }),
  )

export const runAttempt =
  (database: string, fs: FileSystem.FileSystem, home: string) =>
  (current: Attempt, thread: SavedThread) =>
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      if (current._tag === 'Continuation') {
        yield* Deferred.succeed(current.started, undefined)

        yield* loop.run(current.id)

        return
      }

      const { request, accepted, account } = current

      if (thread.archivedAt !== null) {
        return yield* new WorkspaceError({ reason: 'Archived' })
      }

      const prior = yield* savedReceipt(database, request)

      if (Option.isSome(prior)) {
        yield* Deferred.succeed(accepted, prior.value.inputId)

        if (prior.value.resumesAnswer) {
          yield* loop.run(request.id)
        }

        return
      }

      const id = yield* submitInput(loop, request, {
        account: yield* workerAccount(database, thread, account),
        mentions: yield* attemptMentions(fs, home, thread, current),
      })

      yield* Deferred.succeed(accepted, id)

      yield* loop.run(request.id)
    })
