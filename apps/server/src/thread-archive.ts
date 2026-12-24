import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog, withThreadLock } from '@harness/thread-runtime/thread-runtime'
import type { ArchiveCondition, ThreadLockError } from '@harness/thread-runtime/thread-runtime'
import { Clock, Context, Effect, FileSystem, Layer, Option } from 'effect'

import { ThreadExecution } from './thread-execution.ts'
import { unavailable } from './workspace-unavailable.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'
import { archivedCheckout } from './worktree-storage-inspection.ts'

export class ThreadArchive extends Context.Service<
  ThreadArchive,
  {
    readonly archive: (
      id: ThreadId,
      condition?: ArchiveCondition,
    ) => Effect.Effect<WorktreeOutcome, WorkspaceError>
    readonly unarchive: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
    readonly reopen: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
  }
>()('@harness/server/ThreadArchive') {
  static readonly readOnly = Layer.succeed(ThreadArchive, {
    archive: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    unarchive: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    reopen: () => Effect.void,
  })
}

const failure = (reason: WorkspaceError['reason']) => () => new WorkspaceError({ reason })

type CatalogWriteError = {
  readonly _tag: 'ThreadCatalogError' | 'ThreadSettingsOpenRun' | 'ThreadDeletionChanged'
}

type CatalogWrite<A> = Effect.Effect<A, CatalogWriteError | ThreadLockError, FileSystem.FileSystem>

export const withWorkerLocks = <A, E, R>(
  database: string,
  id: ThreadId,
  members: ReadonlyArray<ThreadId>,
  write: Effect.Effect<A, E, R>,
) =>
  members.reduceRight<Effect.Effect<A, E | ThreadLockError, R | FileSystem.FileSystem>>(
    (locked, member) => (member === id ? locked : withThreadLock(database, member, locked)),
    write,
  )

export const lockedCatalogWrite = <A>(database: string, id: ThreadId, write: CatalogWrite<A>) =>
  Effect.gen(function* () {
    const catalog = yield* ThreadCatalog

    return yield* withThreadLock(database, id, write).pipe(
      Effect.catchTag('ThreadLockError', ({ reason }) =>
        reason === 'Busy'
          ? catalog.ensureSettingsEditable(id).pipe(Effect.andThen(Effect.fail(failure('Busy')())))
          : Effect.fail(unavailable()),
      ),
      Effect.catchTags({
        ThreadDeletionChanged: () => Effect.fail(failure('DeletionChanged')()),
        ThreadSettingsOpenRun: () => Effect.fail(failure('OpenRun')()),
        ThreadCatalogError: () => Effect.fail(unavailable()),
      }),
    )
  })

export const coordinatorThread = (id: ThreadId) =>
  Effect.gen(function* () {
    const catalog = yield* ThreadCatalog
    const found = yield* catalog.find(id).pipe(Effect.mapError(unavailable))

    if (Option.isNone(found)) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    if (found.value.coordinator !== null) {
      return yield* new WorkspaceError({ reason: 'WorkerThread' })
    }

    return found.value
  })

export const threadArchiveLayer = (database: string) =>
  Layer.effect(
    ThreadArchive,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const catalog = yield* ThreadCatalog
      const execution = yield* ThreadExecution
      const worktrees = yield* WorktreeReclaim

      const coordinator = (id: ThreadId) =>
        coordinatorThread(id).pipe(Effect.provideService(ThreadCatalog, catalog))

      const archiveWithWorkers = (id: ThreadId, condition?: ArchiveCondition) =>
        Effect.gen(function* () {
          const members = yield* catalog.archives.withWorkers(id)
          const at = yield* Clock.currentTimeMillis

          const archive = Effect.gen(function* () {
            const thread = yield* catalog.find(id)

            const identity = Option.isSome(thread)
              ? yield* archivedCheckout(fs, thread.value)
              : null

            yield* catalog.archives.archive(id, at, identity, condition)
          })

          yield* withWorkerLocks(database, id, members, archive)
        })

      const commitArchive = (id: ThreadId, condition?: ArchiveCondition) =>
        lockedCatalogWrite(database, id, archiveWithWorkers(id, condition)).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(ThreadCatalog, catalog),
        )

      const archive = (id: ThreadId, condition?: ArchiveCondition) =>
        Effect.gen(function* () {
          const thread = yield* coordinator(id)

          if (thread.archivedAt === null || condition?.source !== undefined) {
            yield* worktrees.exclusive(commitArchive(id, condition))
          }

          yield* catalog.archives
            .withWorkers(id)
            .pipe(Effect.flatMap(execution.closeCommandSessions), Effect.mapError(unavailable))

          yield* execution.releaseTaskWorktrees?.(id) ?? Effect.void

          return yield* worktrees.reclaim(thread)
        })

      const unarchive = (id: ThreadId) =>
        Effect.gen(function* () {
          const thread = yield* coordinator(id)

          if (thread.archivedAt === null) {
            return
          }

          yield* worktrees
            .restore({ ...thread, id }, catalog.archives.unarchive(id))
            .pipe(
              Effect.mapError((error) =>
                error.cause instanceof WorkspaceError ? error.cause : unavailable(),
              ),
            )
        })

      const reopen = (id: ThreadId) =>
        catalog.find(id).pipe(
          Effect.mapError(unavailable),
          Effect.flatMap((found) =>
            Option.isSome(found) &&
            found.value.coordinator === null &&
            found.value.archivedAt !== null
              ? unarchive(id)
              : Effect.void,
          ),
        )

      return ThreadArchive.of({ archive, unarchive, reopen })
    }),
  )
