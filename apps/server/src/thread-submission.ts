import type { Submission } from '@harness/agent-loop/thread-input'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Data, Deferred, Effect, Option, Semaphore } from 'effect'

import {
  clientInputRejection,
  joinAttempt,
  needsAttempt,
  savedReceipt,
  takesSteering,
} from './thread-attempt.ts'
import type { Attempt } from './thread-attempt.ts'
import { invalidInput } from './thread-input-delivery.ts'
import type { makeSteering } from './thread-input-delivery.ts'
import type { ThreadLookup } from './thread-lookup.ts'
import { released } from './thread-stop.ts'

type JoinRun<E> = (
  current: Attempt,
  thread: SavedThread,
) => Effect.Effect<InputId, WorkspaceError | E>

type InputOptions<E> = Pick<
  Extract<Attempt, { readonly _tag: 'Input' }>,
  'model' | 'hold' | 'priority' | 'steered' | 'deferred'
> & { readonly join?: JoinRun<E> }

class RunSettling extends Data.TaggedError('RunSettling') {}

export const clientSubmission =
  <A>(
    stored: ThreadLookup,
    holds: (id: ThreadId) => Effect.Effect<boolean, WorkspaceError>,
    submit: <E>(
      request: SubmitThreadInput,
      account: undefined,
      mentions: ReadonlyArray<Mention> | undefined,
      options: InputOptions<E>,
    ) => Effect.Effect<A, WorkspaceError | E>,
    steer: ReturnType<typeof makeSteering>,
    submissions: Semaphore.Semaphore,
  ) =>
  (
    request: SubmitThreadInput,
    mentions?: ReadonlyArray<Mention>,
    { deferred }: Pick<Submission, 'deferred'> = {},
  ) =>
    Effect.suspend(() => {
      const immediate = request.continuation === true || request.answer !== undefined
      const directed = deferred?.conversation !== undefined

      if (directed && immediate) {
        return invalidInput()
      }

      let steered = request.steers === true

      const steerRun = Effect.fnUntraced(function* (thread: SavedThread) {
        const inputId = yield* steer(thread, request, mentions, deferred)

        if (Option.isNone(inputId)) {
          steered = true

          return yield* new RunSettling()
        }

        return inputId.value
      })

      const join: JoinRun<RunSettling> = (current, thread) =>
        !directed && !immediate && takesSteering(current, request)
          ? steerRun(thread)
          : joinAttempt(current, request, deferred)

      return stored(request.id).pipe(
        Effect.flatMap((found) => {
          const rejected = clientInputRejection(found)

          return rejected === undefined
            ? submit(request, undefined, mentions, {
                priority: 'Command',
                deferred,
                steered,
                join,
                hold: immediate ? undefined : holds(request.id),
              })
            : Effect.fail(rejected)
        }),
        Semaphore.withPermit(submissions),
        Effect.retry({ ...released, while: ({ _tag }) => _tag === 'RunSettling' }),
        Effect.catchTag('RunSettling', () => Effect.fail(new WorkspaceError({ reason: 'Busy' }))),
      )
    })

export const makeSubmission =
  (
    database: string,
    stored: ThreadLookup,
    attempts: ReadonlyMap<ThreadId, Attempt>,
    schedule: (attempt: Attempt) => Effect.Effect<void>,
  ) =>
  <E = never>(
    request: SubmitThreadInput,
    account?: string,
    mentions?: ReadonlyArray<Mention>,
    { join, ...options }: InputOptions<E> = {},
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const thread = yield* stored(request.id)

        if (Option.isNone(thread)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        const saved = yield* savedReceipt(database, request, options.deferred)

        const current = attempts.get(request.id)

        if (Option.isSome(saved) && !needsAttempt(saved.value, thread.value, current)) {
          return { inputId: saved.value.inputId, started: false }
        }

        if (current) {
          const inputId = yield* restore(
            join ? join(current, thread.value) : joinAttempt(current, request, options.deferred),
          )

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
