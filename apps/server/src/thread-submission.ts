import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Option, Semaphore } from 'effect'

import type { DirectoryInspection } from './checkout-access.ts'
import { admitReply, admitSubmission } from './thread-admission.ts'
import type { AttemptAdmission, SubmissionAdmission } from './thread-admission.ts'
import { clientInputRejection, joinAttempt, requestReceipt } from './thread-attempt.ts'
import type { Attempt, InputOptions, Receipt } from './thread-attempt.ts'
import type { ThreadClaim } from './thread-claims.ts'

export type Submitted = {
  readonly inputId: InputId
  readonly started: boolean
}

export type Reservation = {
  readonly claim: ThreadClaim
  readonly admission: AttemptAdmission
  readonly inspection: DirectoryInspection | undefined
}

const holdable = ({ continuation, answer }: SubmitThreadInput) =>
  continuation !== true && answer === undefined

const needsAttempt = (saved: Receipt, thread: SavedThread, current: Attempt | undefined) =>
  saved.resume === 'Queued'
    ? thread.coordinator === null
    : saved.resume === 'Answer' && current === undefined

export const makeThreadSubmissions = (options: {
  readonly database: string
  readonly attempts: ReadonlyMap<ThreadId, Attempt>
  readonly titles: boolean
  readonly claimThread: (id: ThreadId) => Effect.Effect<ThreadClaim | undefined>
  readonly inspect: (id: ThreadId) => Effect.Effect<DirectoryInspection | undefined>
  readonly schedule: (attempt: Attempt, reservation?: Reservation) => Effect.Effect<void>
}) => {
  const { database, attempts, titles, claimThread, inspect, schedule } = options

  const start = (
    request: SubmitThreadInput,
    admission: SubmissionAdmission,
    account?: string,
    mentions?: ReadonlyArray<Mention>,
    input: InputOptions = {},
    reservation?: Reservation,
  ): Effect.Effect<Submitted, WorkspaceError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { thread, receipt } = admission

        if (Option.isNone(thread)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        const saved = yield* requestReceipt(receipt, request)

        const current = attempts.get(request.id)

        if (Option.isSome(saved) && !needsAttempt(saved.value, thread.value, current)) {
          return { inputId: saved.value.inputId, started: false }
        }

        if (current) {
          reservation?.claim.release()

          const inputId = yield* restore(joinAttempt(current, request))

          return { inputId, started: false }
        }

        const accepted = Deferred.makeUnsafe<InputId, WorkspaceError>()

        if (Option.isSome(saved) && saved.value.resume === 'Answer') {
          Deferred.doneUnsafe(accepted, Effect.succeed(saved.value.inputId))
        }

        yield* schedule(
          { _tag: 'Input', request, account, mentions, ...input, accepted },
          reservation,
        )

        return { inputId: yield* restore(Deferred.await(accepted)), started: true }
      }),
    )

  const submit = (
    request: SubmitThreadInput,
    account?: string,
    mentions?: ReadonlyArray<Mention>,
    input?: InputOptions,
  ) =>
    Effect.flatMap(admitSubmission(database, request), (admission) =>
      start(request, admission, account, mentions, input),
    )

  const forClients = (
    holds:
      | ((id: ThreadId, scheduled?: boolean) => Effect.Effect<boolean, WorkspaceError>)
      | undefined,
  ) => {
    const permits = Semaphore.makeUnsafe(64)

    const startClient = (
      request: SubmitThreadInput,
      admission: SubmissionAdmission,
      mentions?: ReadonlyArray<Mention>,
      reservation?: Reservation,
    ) => {
      const rejected = clientInputRejection(admission.thread)

      if (rejected !== undefined) {
        return Effect.fail(rejected)
      }

      const input: InputOptions = {
        priority: 'Command',
        hold: holds && holdable(request) ? (scheduled) => holds(request.id, scheduled) : undefined,
      }

      return start(request, admission, undefined, mentions, input, reservation)
    }

    const submitClient = (request: SubmitThreadInput, mentions?: ReadonlyArray<Mention>) =>
      Effect.flatMap(admitSubmission(database, request), (admission) =>
        startClient(request, admission, mentions),
      ).pipe(Semaphore.withPermit(permits))

    const decideReply = Effect.fnUntraced(function* (
      request: SubmitThreadInput,
      admission: SubmissionAdmission,
      reservation?: Reservation,
    ) {
      const thread = Option.getOrUndefined(admission.thread)

      if (thread && thread.coordinator !== null) {
        return yield* new WorkspaceError({ reason: 'WorkerThread' })
      }

      const saved = Option.getOrUndefined(yield* requestReceipt(admission.receipt, request))

      if (saved && saved.resume === undefined) {
        return { inputId: saved.inputId, started: false }
      }

      if (saved?.resume !== 'Queued' && thread && thread.archivedAt !== null) {
        return undefined
      }

      return yield* startClient(request, admission, undefined, reservation)
    })

    const replyClaimed = Effect.fnUntraced(function* (
      request: SubmitThreadInput,
      claim: ThreadClaim,
    ) {
      const quota = holds !== undefined && holdable(request)

      const [admission, inspection] = yield* Effect.all(
        [admitReply(database, request, { titles, quota }), inspect(request.id)],
        { concurrency: 'unbounded' },
      )

      if (!admission) {
        return Option.none()
      }

      return Option.some(yield* decideReply(request, admission, { claim, admission, inspection }))
    })

    const startReply = Effect.fnUntraced(function* (request: SubmitThreadInput) {
      const claimed = yield* Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(claimThread(request.id), (claim) =>
          claim
            ? restore(replyClaimed(request, claim)).pipe(
                Effect.ensuring(Effect.sync(claim.abandon)),
              )
            : Effect.succeedNone,
        ),
      )

      return Option.isSome(claimed)
        ? claimed.value
        : yield* decideReply(request, yield* admitSubmission(database, request))
    }, Semaphore.withPermit(permits))

    const submitReply = (request: SubmitThreadInput, reopen: Effect.Effect<void, WorkspaceError>) =>
      Effect.flatMap(startReply(request), (submitted) =>
        submitted ? Effect.succeed(submitted) : Effect.andThen(reopen, submitClient(request)),
      )

    return { submit: submitClient, submitReply }
  }

  return { submit, forClients }
}
