import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { AgentAttempt } from '@harness/agent-loop/agent-loop'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { inputRun } from '@harness/agent-loop/run-cancellation'
import { AdmittedTail, ThreadReadPolicy, withoutTail } from '@harness/agent-loop/thread-database'
import { inputReceipt, sameAnswer, sameAttachmentIds } from '@harness/agent-loop/thread-input'
import type { Receipt } from '@harness/agent-loop/thread-input'
import { pendingInput } from '@harness/agent-loop/thread-projections'
import { readInputReceiptEvents, ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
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
import type { AttemptAdmission } from './thread-admission.ts'
import { attachmentRejection } from './thread-attachments.ts'

export type { Receipt } from '@harness/agent-loop/thread-input'

export type ContinuationClaim = {
  readonly runId: RunId
  readonly acquire: Effect.Effect<void, WorkspaceError>
}

export type Attempt =
  | {
      readonly _tag: 'Input'
      readonly request: SubmitThreadInput
      readonly account: string | undefined
      readonly mentions: ReadonlyArray<Mention> | undefined
      readonly priority?: 'Command'
      readonly model?: string | undefined
      readonly hold?: ((scheduled?: boolean) => Effect.Effect<boolean, WorkspaceError>) | undefined
      readonly accepted: Deferred.Deferred<InputId, WorkspaceError>
    }
  | {
      readonly _tag: 'Continuation'
      readonly id: ThreadId
      readonly claim: ContinuationClaim | undefined
      readonly started: Deferred.Deferred<void, WorkspaceError>
    }

export const makeContinuations = (
  schedule: (attempt: Attempt) => Effect.Effect<void>,
  attempts: ReadonlyMap<ThreadId, Attempt>,
  wakes: Set<ThreadId>,
) => {
  const continuation = (id: ThreadId, claim?: ContinuationClaim) => {
    const started = Deferred.makeUnsafe<void, WorkspaceError>()

    return Effect.as(schedule({ _tag: 'Continuation', id, started, claim }), started)
  }

  const resume = (id: ThreadId): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (attempts.has(id)) {
        wakes.add(id)

        return Effect.void
      }

      return Effect.asVoid(continuation(id))
    })

  return { continuation, resume }
}

export const threadOf = (attempt: Attempt) =>
  attempt._tag === 'Input' ? attempt.request.id : attempt.id

export const attemptReads = (attempt: Attempt) =>
  Effect.provideService(ThreadReadPolicy, () => {
    if (attempt._tag === 'Continuation') {
      return Deferred.isDoneUnsafe(attempt.started) ? 'Wait' : 'Reject'
    }

    return attempt.priority === 'Command' && !Deferred.isDoneUnsafe(attempt.accepted)
      ? 'Command'
      : 'Wait'
  })

export const isAnswered = (attempt: Attempt) =>
  attempt._tag === 'Input' ? Deferred.isDone(attempt.accepted) : Deferred.isDone(attempt.started)

export const reject = (attempt: Attempt, error: WorkspaceError) =>
  attempt._tag === 'Input'
    ? Deferred.fail(attempt.accepted, error)
    : Deferred.fail(attempt.started, error)

const invalidInput = () => Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))

const continued = (event: ThreadEvent, claim: ContinuationClaim) =>
  'runId' in event &&
  event.runId === claim.runId &&
  event._tag !== 'RunCancelled' &&
  event._tag !== 'RunPaused'

export const confirmProgress = (attempt: Attempt | undefined, event: ThreadEvent) => {
  if (
    attempt?._tag === 'Continuation' &&
    attempt.claim &&
    !Deferred.isDoneUnsafe(attempt.started)
  ) {
    Deferred.doneUnsafe(
      attempt.started,
      continued(event, attempt.claim) ? Effect.void : invalidInput(),
    )
  } else if (
    attempt?._tag === 'Input' &&
    event._tag === 'InputAccepted' &&
    attempt.request.inputId === event.inputId
  ) {
    Deferred.doneUnsafe(attempt.accepted, Effect.succeed(event.inputId))
  }
}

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
  attempt._tag === 'Input' &&
  Option.exists(inputRun(events, attempt.request.inputId), (runId) =>
    events.some((event) => event._tag === 'RunCancelled' && event.runId === runId),
  )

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

export type InputOptions = Pick<
  Extract<Attempt, { readonly _tag: 'Input' }>,
  'model' | 'hold' | 'priority'
>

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

export const savedEvents = (database: string, id: ThreadId, after?: number) =>
  Effect.flatMap(ThreadStore, (store) =>
    after === undefined ? store.read(id) : store.readForFollow(id, after),
  ).pipe(Effect.provide(ThreadStore.sqlite(database)))

export const requestReceipt = <E>(
  events: Effect.Effect<ReadonlyArray<ThreadEvent>, E>,
  request: SubmitThreadInput,
) =>
  Effect.flatMap(events, (saved) =>
    inputReceipt(saved, request).pipe(Effect.catchTag('InputIdConflict', invalidInput)),
  )

export const savedReceipt = (database: string, request: SubmitThreadInput) =>
  requestReceipt(
    readInputReceiptEvents(database, request.id, request.inputId).pipe(
      Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })),
    ),
    request,
  )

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
  attempt: AgentAttempt,
  held: boolean,
  request: SubmitThreadInput,
  {
    account,
    mentions,
    model,
  }: {
    readonly account: string | undefined
    readonly mentions: ReadonlyArray<Mention>
    readonly model: string | undefined
  },
) =>
  attempt
    .submit(
      {
        inputId: request.inputId,
        text: request.text,
        attachmentIds: request.attachmentIds,
        answer: request.answer,
        continuation: request.continuation,
        account,
        mentions,
        model,
      },
      held ? 'Hold' : 'Run',
    )
    .pipe(
      Effect.catchTags({
        InputIdConflict: invalidInput,
        AnswerRejected: invalidInput,
        InvalidMentions: invalidInput,
        ContinuationRejected: invalidInput,
        AttachmentError: (error) => Effect.fail(attachmentRejection(error)),
      }),
    )

const continueRun = Effect.fnUntraced(function* (
  loop: AgentLoop['Service'],
  { id, started, claim }: Extract<Attempt, { readonly _tag: 'Continuation' }>,
) {
  if (claim) {
    yield* claim.acquire
  } else {
    yield* Deferred.succeed(started, undefined)
  }

  yield* loop.run(id)

  if (!Deferred.isDoneUnsafe(started)) {
    return yield* new WorkspaceError({ reason: 'Unavailable' })
  }
})

const replayInput = Effect.fnUntraced(function* (
  database: string,
  loop: AgentLoop['Service'],
  current: Extract<Attempt, { readonly _tag: 'Input' }>,
  prior: Receipt,
  queued: boolean | undefined,
  thread: SavedThread,
  held: boolean,
) {
  const { request, accepted } = current

  if (prior.resume === 'Queued' && thread.coordinator === null && !held) {
    const pending =
      queued ??
      pendingInput(yield* savedEvents(database, request.id)).some(
        ({ inputId }) => inputId === request.inputId,
      )

    if (!pending) {
      return yield* new WorkspaceError({ reason: 'InvalidAccount' })
    }

    yield* loop.run(request.id)

    if (!Deferred.isDoneUnsafe(accepted)) {
      return yield* new WorkspaceError({ reason: 'Busy' })
    }

    return
  }

  yield* Deferred.succeed(accepted, prior.inputId)

  if (prior.resume === 'Answer') {
    yield* loop.run(request.id)
  }
})

const withoutAdmission = { tail: withoutTail, scheduled: undefined }

export const runAttempt =
  (database: string, fs: FileSystem.FileSystem, home: string) =>
  (
    current: Attempt,
    thread: SavedThread,
    { tail, scheduled }: Pick<AttemptAdmission, 'tail' | 'scheduled'> = withoutAdmission,
  ) =>
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      if (thread.archivedAt !== null) {
        return yield* new WorkspaceError({ reason: 'Archived' })
      }

      const attempt = yield* loop.beginAttempt(threadOf(current), (inputId) => {
        if (current._tag === 'Input' && current.request.inputId === inputId) {
          Deferred.doneUnsafe(current.accepted, Effect.succeed(inputId))
        }
      })

      if (current._tag === 'Continuation') {
        return yield* continueRun(loop, current)
      }

      const { request, account, model } = current
      const held = current.hold ? yield* current.hold(scheduled) : false

      const receipt = yield* attempt
        .receipt(request)
        .pipe(
          Effect.provideService(AdmittedTail, tail.take),
          Effect.catchTag('InputIdConflict', invalidInput),
        )

      const prior = receipt?.prior ?? (yield* savedReceipt(database, request))

      if (Option.isSome(prior)) {
        return yield* replayInput(
          database,
          loop,
          current,
          prior.value,
          receipt?.queued,
          thread,
          held,
        )
      }

      yield* submitInput(attempt, held, request, {
        account: yield* workerAccount(database, thread, account),
        mentions: yield* attemptMentions(fs, home, thread, current),
        model,
      })

      if (!held) {
        yield* loop.run(request.id)
      }
    }).pipe(Effect.scoped)
