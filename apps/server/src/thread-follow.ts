import { runIsObserved } from '@harness/agent-loop/thread-status'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { FollowThread } from '@harness/contracts/workspace-rpc'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Option } from 'effect'

import { clientInputRejection, savedEvents } from './thread-attempt.ts'
import type { Attempt } from './thread-attempt.ts'
import type { makeContinuations } from './thread-continuations.ts'
import type { ThreadLookup } from './thread-lookup.ts'
import type { makeThreadOutputs } from './thread-outputs.ts'
import { unavailable } from './workspace-unavailable.ts'

type Followed = {
  readonly database: string
  readonly stored: ThreadLookup
  readonly outputs: ReturnType<typeof makeThreadOutputs>
  readonly attempts: ReadonlyMap<ThreadId, Attempt>
  readonly workingDirectory: (
    thread: SavedThread & { readonly id: ThreadId },
  ) => Effect.Effect<unknown, WorkspaceError>
  readonly continuation: ReturnType<typeof makeContinuations>['continuation']
}

export const makeThreadFollow =
  ({ database, stored, outputs, attempts, workingDirectory, continuation }: Followed) =>
  ({ id, after, resume }: FollowThread) =>
    outputs.follow({
      id,
      after,
      events: savedEvents(database, id, after).pipe(Effect.mapError(unavailable)),
      isOwned: (history) => runIsObserved(history, attempts.has(id)),
      start: Effect.gen(function* () {
        const found = yield* stored(id)

        if (Option.isNone(found)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        if (resume && clientInputRejection(found) === undefined && !attempts.has(id)) {
          yield* workingDirectory({ ...found.value, id })

          yield* Effect.suspend(() =>
            attempts.has(id) ? Effect.void : Effect.flatMap(continuation(id), Deferred.await),
          )
        }
      }),
    })
