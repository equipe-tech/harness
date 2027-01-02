import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ThreadStoreError } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import type { CompactionReceipt, CompactThread } from '@harness/contracts/thread-compaction'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SavedThread, ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Option } from 'effect'
import type { PlatformError, Scope, Semaphore } from 'effect'

import { clientInputRejection } from './thread-attempt.ts'
import { ownerError } from './thread-cancellation.ts'
import type { RunOwner } from './thread-cancellation.ts'
import type { ThreadLookup } from './thread-lookup.ts'
import { released } from './thread-stop.ts'

export const makeThreadCompaction = (options: {
  readonly stored: ThreadLookup
  readonly authority: ThreadAuthority
  readonly owner: (id: ThreadId) => RunOwner | undefined
  readonly isRunning: (id: ThreadId) => boolean
  readonly ownerTurn: (id: ThreadId) => Effect.Effect<Semaphore.Semaphore, never, Scope.Scope>
  readonly runtime: (
    thread: SavedThread,
  ) => Effect.Effect<
    Context.Context<AgentLoop>,
    PlatformError.PlatformError | ThreadStoreError | WorkspaceError,
    Scope.Scope
  >
}) => {
  const { stored, authority, owner, isRunning, ownerTurn, runtime } = options

  const compactIdle = (thread: SavedThread, { id, compaction }: CompactThread) =>
    Effect.gen(function* () {
      const turn = yield* ownerTurn(id)

      return yield* turn.withPermit(
        authority.withOwnership(id, () =>
          Effect.scoped(
            Effect.gen(function* () {
              const loop = Context.get(yield* runtime(thread), AgentLoop)

              return yield* loop.compact(id, compaction)
            }),
          ),
        ),
      )
    }).pipe(
      Effect.scoped,
      Effect.catchTag('ThreadLockError', ({ reason }) =>
        Effect.fail(new WorkspaceError({ reason })),
      ),
      Effect.mapError(ownerError),
    )

  return (request: CompactThread): Effect.Effect<CompactionReceipt, WorkspaceError> =>
    Effect.gen(function* () {
      const found = yield* stored(request.id)

      if (Option.isNone(found)) {
        return yield* new WorkspaceError({ reason: 'NotFound' })
      }

      const rejected = clientInputRejection(found)

      if (rejected !== undefined) {
        return yield* rejected
      }

      const live = owner(request.id)

      if (live?.compact !== undefined) {
        return yield* live.compact(request.compaction).pipe(Effect.mapError(ownerError))
      }

      return isRunning(request.id)
        ? yield* new WorkspaceError({ reason: 'Busy' })
        : yield* compactIdle(found.value, request)
    }).pipe(Effect.retry({ ...released, while: ({ reason }) => reason === 'Busy' }))
}
