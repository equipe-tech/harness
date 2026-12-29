import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Data, Deferred, Effect, Option } from 'effect'

import {
  clientInputRejection,
  joinAttempt,
  needsAttempt,
  savedReceipt,
  takesSteering,
} from './thread-attempt.ts'
import type { Attempt } from './thread-attempt.ts'
import type { makeSteering } from './thread-input-delivery.ts'
import type { ThreadLookup } from './thread-lookup.ts'
import { released } from './thread-stop.ts'

type InputOptions = Pick<
  Extract<Attempt, { readonly _tag: 'Input' }>,
  'model' | 'hold' | 'priority'
> & { readonly steers?: boolean }

class RunSettling extends Data.TaggedError('RunSettling') {}

const steerRun = (delivery: ReturnType<ReturnType<typeof makeSteering>>) =>
  Effect.flatMap(
    delivery,
    Option.match({ onNone: () => Effect.fail(new RunSettling()), onSome: Effect.succeed }),
  )

export const clientSubmission =
  <A>(
    stored: ThreadLookup,
    holds: (id: ThreadId) => Effect.Effect<boolean, WorkspaceError>,
    submit: (
      request: SubmitThreadInput,
      account: undefined,
      mentions: ReadonlyArray<Mention> | undefined,
      options: InputOptions,
    ) => Effect.Effect<A, WorkspaceError>,
  ) =>
  (request: SubmitThreadInput, mentions?: ReadonlyArray<Mention>) =>
    stored(request.id).pipe(
      Effect.flatMap((found) => {
        const rejected = clientInputRejection(found)

        if (rejected !== undefined) {
          return Effect.fail(rejected)
        }

        const immediate = request.continuation === true || request.answer !== undefined

        return submit(request, undefined, mentions, {
          priority: 'Command',
          steers: !immediate,
          hold: immediate ? undefined : holds(request.id),
        })
      }),
    )

export const makeSubmission =
  (
    database: string,
    stored: ThreadLookup,
    attempts: ReadonlyMap<ThreadId, Attempt>,
    schedule: (attempt: Attempt) => Effect.Effect<void>,
    steer: ReturnType<typeof makeSteering>,
  ) =>
  (
    request: SubmitThreadInput,
    account?: string,
    mentions?: ReadonlyArray<Mention>,
    { steers = false, ...options }: InputOptions = {},
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const thread = yield* stored(request.id)

        if (Option.isNone(thread)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        const saved = yield* savedReceipt(database, request)

        const current = attempts.get(request.id)

        if (Option.isSome(saved) && !needsAttempt(saved.value, thread.value, current)) {
          return { inputId: saved.value.inputId, started: false }
        }

        if (current) {
          const inputId = yield* restore(
            steers && takesSteering(current, request)
              ? steerRun(steer(thread.value, request, mentions))
              : joinAttempt(current, request),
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
    ).pipe(
      Effect.retry({ ...released, while: ({ _tag }) => _tag === 'RunSettling' }),
      Effect.catchTag('RunSettling', () => Effect.fail(new WorkspaceError({ reason: 'Busy' }))),
    )
