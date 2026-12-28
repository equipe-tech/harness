import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { inputRun, withdrawSavedInput } from '@harness/agent-loop/run-cancellation'
import { ThreadReadPolicy } from '@harness/agent-loop/thread-database'
import { matchInput, sameAnswer, sameAttachmentIds } from '@harness/agent-loop/thread-input'
import type { Submission } from '@harness/agent-loop/thread-input'
import { pendingInput, submittedInput } from '@harness/agent-loop/thread-projections'
import { readInputReceiptEvents, ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { sameMentions } from '@harness/contracts/mention'
import type { Mention } from '@harness/contracts/mention'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { readStoredThread, ThreadLockError } from '@harness/thread-runtime/thread-runtime'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Option } from 'effect'
import type { Cause, FileSystem, Semaphore } from 'effect'

import { deliverAgent, prepareAgentDelivery, waitingForAgent } from './agent-delivery.ts'
import type { AgentAttempt, AgentWake } from './agent-delivery.ts'
import { resolveSkillMentions } from './skills.ts'
import { attachmentRejection } from './thread-attachments.ts'
import type { ThreadLookup } from './thread-lookup.ts'

export type ContinuationClaim = {
  readonly runId: RunId
  readonly acquire: Effect.Effect<void, WorkspaceError>
}

export type Attempt =
  | AgentAttempt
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
      readonly agentWait?: AgentWake | undefined
      readonly claim: ContinuationClaim | undefined
      readonly started: Deferred.Deferred<void, WorkspaceError>
    }

export const makeContinuations = (
  schedule: (attempt: Attempt) => Effect.Effect<void>,
  attempts: ReadonlyMap<ThreadId, Attempt>,
) => {
  const wakes = new Set<ThreadId>()

  const continuation = (id: ThreadId, claim?: ContinuationClaim, agentWait?: AgentWake) => {
    const started = Deferred.makeUnsafe<void, WorkspaceError>()

    return Effect.as(schedule({ _tag: 'Continuation', id, started, claim, agentWait }), started)
  }

  const resume = (id: ThreadId): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (attempts.has(id)) {
        wakes.add(id)

        return Effect.void
      }

      return Effect.asVoid(continuation(id))
    })

  const wake = (id: ThreadId) => (wakes.delete(id) ? resume(id) : Effect.void)

  return { continuation, resume, wake }
}

export const threadOf = (attempt: Attempt) =>
  attempt._tag === 'Input' ? attempt.request.id : attempt.id

export const attemptReads = (attempt: Attempt) =>
  Effect.provideService(ThreadReadPolicy, () => {
    if (attempt._tag === 'Agent') {
      return 'Wait'
    }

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

const confirmContinuation = (
  attempt: Extract<Attempt, { _tag: 'Continuation' }>,
  event: ThreadEvent,
) => {
  if (attempt.claim && !Deferred.isDoneUnsafe(attempt.started)) {
    Deferred.doneUnsafe(
      attempt.started,
      continued(event, attempt.claim) ? Effect.void : invalidInput(),
    )
  }
}

export const confirmProgress = (attempt: Attempt | undefined, event: ThreadEvent) => {
  if (attempt?._tag === 'Continuation') {
    return confirmContinuation(attempt, event)
  }

  if (event._tag !== 'InputAccepted') {
    return
  }

  if (attempt?._tag === 'Agent' && attempt.inputId === event.inputId) {
    Deferred.doneUnsafe(attempt.started, Effect.void)
  } else if (attempt?._tag === 'Input' && attempt.request.inputId === event.inputId) {
    Deferred.doneUnsafe(attempt.accepted, Effect.succeed(event.inputId))
  }
}

export const rejection = (cause: Cause.Cause<unknown>) => {
  const error = cause.reasons.find((reason) => reason._tag === 'Fail')?.error

  if (error instanceof WorkspaceError) {
    return error
  }

  return new WorkspaceError({
    reason: error instanceof ThreadLockError ? error.reason : 'Unavailable',
  })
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

const workerAccount = (
  stored: ThreadLookup,
  thread: Pick<SavedThread, 'coordinator' | 'model'>,
  account: string | undefined,
) =>
  Effect.gen(function* () {
    if (account === undefined || thread.coordinator === null) {
      return account
    }

    const coordinator = yield* stored(thread.coordinator)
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

const wakesOnSavedOutcome = (database: string, id: ThreadId) =>
  Effect.flatMap(ThreadStore, (store) => store.wakesOnOutcome(id)).pipe(
    Effect.provide(ThreadStore.sqlite(database)),
  )

const authorizeAgentCheckout = (database: string, attempt: AgentAttempt) =>
  attempt.authorize.pipe(
    Effect.tapError((error) =>
      error.reason === 'Unauthorized' && attempt.delivery !== 'Recover'
        ? withdrawSavedInput(attempt.id, attempt.inputId).pipe(
            Effect.provide(ThreadStore.sqlite(database)),
          )
        : Effect.void,
    ),
  )

export const prepareAttempt = Effect.fnUntraced(function* (
  database: string,
  thread: SavedThread & { readonly id: ThreadId },
  attempt: Attempt,
  checkDirectory: Effect.Effect<unknown, WorkspaceError>,
) {
  if (thread.archivedAt !== null) {
    return yield* new WorkspaceError({ reason: 'Archived' })
  }

  if (attempt._tag === 'Agent' || (attempt._tag === 'Continuation' && attempt.agentWait)) {
    if (thread.coordinator !== null) {
      return yield* new WorkspaceError({ reason: 'WorkerThread' })
    }

    const events = yield* savedEvents(database, thread.id)

    const ready =
      attempt._tag === 'Agent'
        ? yield* prepareAgentDelivery(
            events,
            attempt,
            yield* wakesOnSavedOutcome(database, thread.id),
          )
        : waitingForAgent(events, attempt.agentWait)

    if (!ready) {
      if (attempt._tag === 'Continuation') {
        yield* Deferred.succeed(attempt.started, undefined)
      }

      return false
    }

    if (attempt._tag === 'Agent') {
      yield* authorizeAgentCheckout(database, attempt)
    }
  }

  yield* checkDirectory

  return true
})

type Receipt = {
  readonly inputId: InputId
  readonly resume: 'Queued' | 'Answer' | undefined
}

export const needsAttempt = (saved: Receipt, thread: SavedThread, current: Attempt | undefined) =>
  saved.resume === 'Queued'
    ? thread.coordinator === null
    : saved.resume === 'Answer' && current === undefined

const receiptResume = (
  prior: NonNullable<ReturnType<typeof submittedInput>>,
  last: ThreadEvent | undefined,
): Receipt['resume'] => {
  if (prior._tag === 'InputQueued') {
    return last?._tag === 'InputAccepted' ? undefined : 'Queued'
  }

  return last?._tag === 'ToolCallFinished' && last.sequence === prior.sequence + 1
    ? 'Answer'
    : undefined
}

export const savedReceipt = (database: string, request: SubmitThreadInput) =>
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
      answer: request.answer,
      continuation: request.continuation,
    }

    const last = events.at(-1)

    if (
      !matchInput(prior, submission) ||
      (prior._tag === 'InputQueued' && last?._tag === 'InputWithdrawn')
    ) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    return Option.some<Receipt>({ inputId: prior.inputId, resume: receiptResume(prior, last) })
  })

const replyReceipt = (database: string, stored: ThreadLookup, request: SubmitThreadInput) =>
  Effect.gen(function* () {
    const found = yield* stored(request.id)

    if (Option.isSome(found) && found.value.coordinator !== null) {
      return yield* new WorkspaceError({ reason: 'WorkerThread' })
    }

    return Option.getOrUndefined(yield* savedReceipt(database, request))
  })

export const submitReply = (
  database: string,
  stored: ThreadLookup,
  request: SubmitThreadInput,
  reopen: Effect.Effect<void, WorkspaceError>,
  submit: Effect.Effect<{ readonly inputId: InputId; readonly started: boolean }, WorkspaceError>,
  submissions: Semaphore.Semaphore,
) =>
  Effect.gen(function* () {
    const saved = yield* submissions.withPermit(replyReceipt(database, stored, request))

    if (saved && saved.resume === undefined) {
      return { inputId: saved.inputId, started: false }
    }

    if (saved?.resume !== 'Queued') {
      yield* reopen
    }

    return yield* submissions.withPermit(submit)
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
    Effect.catchTags({
      InputIdConflict: invalidInput,
      AnswerRejected: invalidInput,
      InvalidMentions: invalidInput,
      ContinuationRejected: invalidInput,
      AttachmentError: (error) => Effect.fail(attachmentRejection(error)),
    }),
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

  yield* loop.run(request.id, 'NonAgent')

  if (!Deferred.isDoneUnsafe(accepted)) {
    return yield* new WorkspaceError({ reason: 'Busy' })
  }
})

const continueRun = Effect.fnUntraced(function* (
  database: string,
  loop: AgentLoop['Service'],
  { id, started, claim, agentWait }: Extract<Attempt, { readonly _tag: 'Continuation' }>,
) {
  if (!agentWait) {
    yield* Effect.provide(Effect.void, ThreadStore.sqlite(database))
  }

  if (claim) {
    yield* claim.acquire
  } else {
    yield* Deferred.succeed(started, undefined)
  }

  yield* loop.run(id, 'NonAgent')

  if (!Deferred.isDoneUnsafe(started)) {
    return yield* new WorkspaceError({ reason: 'Unavailable' })
  }
})

export const runAttempt =
  (
    database: string,
    fs: FileSystem.FileSystem,
    home: string,
    stored: ThreadLookup = (id) => storedThread(database, id),
  ) =>
  (current: Attempt, thread: SavedThread) =>
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      if (current._tag === 'Agent') {
        return yield* deliverAgent(loop, current)
      }

      if (current._tag === 'Continuation') {
        return yield* continueRun(database, loop, current)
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
          yield* loop.run(request.id, 'NonAgent')
        }

        return
      }

      const id = yield* submitInput(loop, request, {
        account: yield* workerAccount(stored, thread, account),
        mentions: yield* attemptMentions(fs, home, thread, current),
        model,
      })

      yield* Deferred.succeed(accepted, id)

      if (!held) {
        yield* loop.run(request.id, 'NonAgent')
      }
    })
