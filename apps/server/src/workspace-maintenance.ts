import type { ThreadId } from '@harness/contracts/ids'
import type { CheckoutReport, RepairCheckout } from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog, withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer, Option } from 'effect'

import { coordinatorThread, withWorkerLocks } from './thread-archive.ts'
import { ThreadExecution } from './thread-execution.ts'
import { unavailable } from './workspace-unavailable.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const denied = Effect.fail(new WorkspaceError({ reason: 'ReadOnly' }))

export class WorkspaceMaintenance extends Context.Service<
  WorkspaceMaintenance,
  Pick<WorktreeReclaim['Service'], 'storage' | 'clean' | 'configure'> & {
    readonly inspect: (id: ThreadId) => Effect.Effect<CheckoutReport, WorkspaceError>
    readonly repair: (request: RepairCheckout) => Effect.Effect<void, WorkspaceError>
  }
>()('@harness/server/WorkspaceMaintenance') {
  static readonly readOnly = Layer.succeed(WorkspaceMaintenance, {
    storage: denied,
    clean: () => denied,
    configure: () => denied,
    inspect: () => denied,
    repair: () => denied,
  })

  static readonly layer = (database: string) =>
    Layer.effect(
      WorkspaceMaintenance,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const catalog = yield* ThreadCatalog
        const execution = yield* ThreadExecution
        const { storage, clean, configure, recovery, exclusive } = yield* WorktreeReclaim

        const current = (id: ThreadId) =>
          coordinatorThread(id).pipe(
            Effect.provideService(ThreadCatalog, catalog),
            Effect.map((thread) => ({ ...thread, id })),
          )

        const inspect = (id: ThreadId) => Effect.flatMap(current(id), recovery.inspect)

        const repair = (request: RepairCheckout) => {
          const { id } = request

          const apply = Effect.gen(function* () {
            const thread = yield* current(id)

            if (thread.archivedAt !== null) {
              const saved = yield* catalog.archives
                .reclaimed(thread.cwd)
                .pipe(Effect.mapError(unavailable))

              if (Option.isSome(saved) || request.action._tag === 'Reconnect') {
                return yield* new WorkspaceError({ reason: 'Archived' })
              }
            }

            const members = yield* catalog.archives
              .withWorkers(id)
              .pipe(Effect.mapError(unavailable))

            yield* withWorkerLocks(database, id, members, recovery.repair(thread, request))

            if (request.action._tag === 'Fetch') {
              return
            }

            yield* execution.closeCommandSessions(members)

            for (const member of members) {
              execution.changes.publish(member, 'Interactive')
            }
          })

          const change = withThreadLock(database, id, apply)

          return (request.action._tag === 'Fetch' ? change : exclusive(change)).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.catchTag('ThreadLockError', ({ reason }) =>
              Effect.fail(new WorkspaceError({ reason })),
            ),
          )
        }

        return WorkspaceMaintenance.of({ storage, clean, configure, inspect, repair })
      }),
    )
}
