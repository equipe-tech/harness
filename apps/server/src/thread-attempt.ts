import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { inputRun } from '@harness/agent-loop/run-cancellation'
import { ThreadReadPolicy } from '@harness/agent-loop/thread-database'
import { matchInput, sameAnswer, sameAttachmentIds } from '@harness/agent-loop/thread-input'
import type { InputRejection, Submission } from '@harness/agent-loop/thread-input'
import { pendingInput, submittedInput } from '@harness/agent-loop/thread-projections'
import { readInputReceiptEvents, ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { sameMentions } from '@harness/contracts/mention'
import type { Mention } from '@harness/contracts/mention'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SteerThreadRun, SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { readStoredThread } from '@harness/thread-runtime/thread-runtime'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Option } from 'effect'
import type { Cause, FileSystem } from 'effect'

import { resolveSkillMentions } from './skills.ts'
import { attachmentRejection } from './thread-attachments.ts'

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
      readonly hold?: Effect.Effect<boolean, WorkspaceError> | undefined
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

    if (Deferred.isDoneUnsafe(attempt.accepted)) {
      return 'Wait'
    }

    return attempt.priority ?? 'Reject'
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

type InputOptions = Pick<
  Extract<Attempt, { readonly _tag: 'Input' }>,
  'model' | 'hold' | 'priority'
>

export const clientSubmission =
  <A>(
    database: string,
    holds: (id: ThreadId) => Effect.Effect<boolean, WorkspaceError>,
    submit: (
      request: SubmitThreadInput,
      account: undefined,
      mentions: ReadonlyArray<Mention> | undefined,
      options: InputOptions,
    ) => Effect.Effect<A, WorkspaceError>,
  ) =>
  (request: SubmitThreadInput, mentions?: ReadonlyArray<Mention>) =>
    storedThread(database, request.id).pipe(
      Effect.flatMap((found) => {
        const rejected = clientInputRejection(found)

        if (rejected !== undefined) {
          return Effect.fail(rejected)
        }

        const immediate = request.continuation === true || request.answer !== undefined

        return submit(request, undefined, mentions, {
          priority: 'Command',
          hold: immediate ? undefined : holds(request.id),
        })
      }),
    )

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

type Receipt = {
  readonly inputId: InputId
  readonly resume: 'Queued' | 'Answer' | undefined
}

const needsAttempt = (saved: Receipt, thread: SavedThread, current: Attempt | undefined) =>
  saved.resume === 'Queued'
    ? thread.coordinator === null
    : saved.resume === 'Answer' && current === undefined

const receiptResume = (
  prior: NonNullable<ReturnType<typeof submittedInput>>,
  last: ThreadEvent | undefined,
): Receipt['resume'] => {
  if (prior._tag === 'InputQueued') {
    return last?._tag === 'InputAccepted' || prior.steerRunId !== undefined ? undefined : 'Queued'
  }

  return last?._tag === 'ToolCallFinished' && last.sequence === prior.sequence + 1
    ? 'Answer'
    : undefined
}

export const savedReceipt = (database: string, request: SubmitThreadInput | SteerThreadRun) =>
  Effect.gen(function* () {
    const events = yield* readInputReceiptEvents(database, request.id, request.inputId).pipe(
      Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })),
    )

    const prior = submittedInput(events, request.inputId)

    if (prior === undefined) {
      return Option.none<Receipt>()
    }

    const submission: Submission = {
      text: request.text,
      attachmentIds: request.attachmentIds ?? [],
      mentions: request.mentions ?? [],
      ...('runId' in request
        ? { steerRunId: request.runId }
        : { answer: request.answer, continuation: request.continuation }),
    }

    const last = events.at(-1)

    if (!matchInput(prior, submission)) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    if (last?._tag === 'InputWithdrawn') {
      return yield* new WorkspaceError({
        reason: 'runId' in request ? 'RunChanged' : 'InvalidInput',
      })
    }

    return Option.some<Receipt>({ inputId: prior.inputId, resume: receiptResume(prior, last) })
  })

export const makeThreadSubmission =
  (
    database: string,
    attempts: ReadonlyMap<ThreadId, Attempt>,
    schedule: (next: Attempt) => Effect.Effect<void>,
  ) =>
  (
    request: SubmitThreadInput,
    account?: string,
    mentions?: ReadonlyArray<Mention>,
    options: InputOptions = {},
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const thread = yield* storedThread(database, request.id)

        if (Option.isNone(thread)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        const saved = yield* savedReceipt(database, request)

        const current = attempts.get(request.id)

        if (Option.isSome(saved) && !needsAttempt(saved.value, thread.value, current)) {
          return { inputId: saved.value.inputId, started: false }
        }

        if (current) {
          const inputId = yield* restore(joinAttempt(current, request))

          return { inputId, started: false }
        }

        const accepted = Deferred.makeUnsafe<InputId, WorkspaceError>()

        if (Option.isSome(saved) && saved.value.resume === 'Answer') {
          Deferred.doneUnsafe(accepted, Effect.succeed(saved.value.inputId))
        }

        yield* schedule({ _tag: 'Input', request, account, mentions, ...options, accepted })

        return { inputId: yield* restore(Deferred.await(accepted)), started: true }
      }),
    )

export const submitReply = (
  database: string,
  request: SubmitThreadInput,
  reopen: Effect.Effect<void, WorkspaceError>,
  submit: Effect.Effect<{ readonly inputId: InputId; readonly started: boolean }, WorkspaceError>,
) =>
  Effect.gen(function* () {
    const found = yield* storedThread(database, request.id)

    if (Option.isSome(found) && found.value.coordinator !== null) {
      return yield* new WorkspaceError({ reason: 'WorkerThread' })
    }

    const saved = Option.getOrUndefined(yield* savedReceipt(database, request))

    if (saved && saved.resume === undefined) {
      return { inputId: saved.inputId, started: false }
    }

    if (saved?.resume !== 'Queued') {
      yield* reopen
    }

    return yield* submit
  })

const attemptMentions = (
  fs: FileSystem.FileSystem,
  home: string,
  thread: SavedThread,
  { request, mentions }: Extract<Attempt, { readonly _tag: 'Input' }>,
) =>
  mentions === undefined
    ? resolveSkillMentions(fs, thread.cwd, home, request.mentions ?? [])
    : Effect.succeed(mentions)

export const inputRejection = (error: InputRejection) => {
  switch (error._tag) {
    case 'AttachmentError':
      return attachmentRejection(error)
    case 'RunChanged':
      return new WorkspaceError({ reason: 'RunChanged' })
    default:
      return new WorkspaceError({ reason: 'InvalidInput' })
  }
}

const submitInput = (
  loop: AgentLoop['Service'],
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
  (request.continuation === true
    ? loop.requestContinuation(request.id, request.inputId, model)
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
    Effect.mapError((error) => (error._tag === 'ThreadStoreError' ? error : inputRejection(error))),
  )

const resumeQueuedInput = Effect.fnUntraced(function* (
  database: string,
  loop: AgentLoop['Service'],
  { request, accepted }: Extract<Attempt, { readonly _tag: 'Input' }>,
) {
  const events = yield* savedEvents(database, request.id)

  if (!pendingInput(events).some(({ inputId }) => inputId === request.inputId)) {
    return yield* new WorkspaceError({ reason: 'InvalidAccount' })
  }

  yield* loop.run(request.id)

  if (!Deferred.isDoneUnsafe(accepted)) {
    return yield* new WorkspaceError({ reason: 'Busy' })
  }
})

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

export const runAttempt =
  (database: string, fs: FileSystem.FileSystem, home: string) =>
  (current: Attempt, thread: SavedThread) =>
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      if (thread.archivedAt !== null) {
        return yield* new WorkspaceError({ reason: 'Archived' })
      }

      if (current._tag === 'Continuation') {
        return yield* continueRun(loop, current)
      }

      const { request, accepted, account, model } = current
      const held = current.hold ? yield* current.hold : false

      const prior = yield* savedReceipt(database, request)

      if (Option.isSome(prior)) {
        if (prior.value.resume === 'Queued' && thread.coordinator === null && !held) {
          return yield* resumeQueuedInput(database, loop, current)
        }

        yield* Deferred.succeed(accepted, prior.value.inputId)

        if (prior.value.resume === 'Answer') {
          yield* loop.run(request.id)
        }

        return
      }

      const id = yield* submitInput(loop, request, {
        account: yield* workerAccount(database, thread, account),
        mentions: yield* attemptMentions(fs, home, thread, current),
        model,
      })

      yield* Deferred.succeed(accepted, id)

      if (!held) {
        yield* loop.run(request.id)
      }
    })
