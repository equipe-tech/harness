import type { ConfirmedTeam } from '@harness/contracts/coordination'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { isWorker, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import type {
  ArchiveCondition,
  SavedThread,
  ThreadAuthority,
  ThreadLockError,
} from '@harness/thread-runtime/thread-runtime'
import { Clock, Context, Duration, Effect, FileSystem, Layer, Option } from 'effect'
import type { Fiber } from 'effect'

import { catalogThread } from './project-folders.ts'
import { stopSideChats } from './side-chat-stops.ts'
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
    ) => Effect.Effect<Fiber.Fiber<WorktreeOutcome>, WorkspaceError>
    readonly unarchive: (
      id: ThreadId,
      confirmed?: ConfirmedTeam,
    ) => Effect.Effect<void, WorkspaceError>
    readonly reopen: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
  }
>()('@harness/server/ThreadArchive') {
  static readonly readOnly = Layer.succeed(ThreadArchive, {
    archive: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    unarchive: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    reopen: () => Effect.void,
  })
}

const failure = (reason: WorkspaceError['reason']) => new WorkspaceError({ reason })

type CatalogWriteError = {
  readonly _tag:
    | 'ThreadCatalogError'
    | 'ThreadSettingsOpenRun'
    | 'ThreadInheritorOpenRun'
    | 'ThreadInheritorChanged'
    | 'ThreadDeletionChanged'
}

type CatalogWrite<A> = Effect.Effect<A, CatalogWriteError | ThreadLockError>

export const withWorkerLocks = <A, E, R>(
  authority: ThreadAuthority,
  id: ThreadId,
  members: ReadonlyArray<ThreadId>,
  write: Effect.Effect<A, E, R>,
) =>
  members.reduceRight<Effect.Effect<A, E | ThreadLockError, R>>(
    (locked, member) => (member === id ? locked : authority.withOwnership(member, () => locked)),
    write,
  )

export const lockedCatalogWrite = <A>(
  authority: ThreadAuthority,
  id: ThreadId,
  write: CatalogWrite<A>,
) =>
  Effect.gen(function* () {
    const catalog = yield* ThreadCatalog

    return yield* authority
      .withOwnership(id, () => write)
      .pipe(
        Effect.catchTag('ThreadLockError', ({ reason }) =>
          reason === 'Busy'
            ? catalog.ensureSettingsEditable(id).pipe(Effect.andThen(Effect.fail(failure('Busy'))))
            : Effect.fail(unavailable()),
        ),
        Effect.catchTags({
          ThreadDeletionChanged: () => Effect.fail(failure('DeletionChanged')),
          ThreadInheritorChanged: () => Effect.fail(failure('DeletionChanged')),
          ThreadSettingsOpenRun: () => Effect.fail(failure('OpenRun')),
          ThreadInheritorOpenRun: () => Effect.fail(failure('InheritorOpenRun')),
          ThreadCatalogError: () => Effect.fail(unavailable()),
        }),
      )
  })

export const coordinatorThread = (id: ThreadId) =>
  Effect.gen(function* () {
    const catalog = yield* ThreadCatalog
    const thread = yield* catalogThread(catalog, id)

    if (thread.coordinator !== null) {
      return yield* new WorkspaceError({ reason: 'WorkerThread' })
    }

    return thread
  })

export const archiveGraceMs = 15_000

export const threadArchiveLayer = (
  authority: ThreadAuthority,
  cleanupDelay: Duration.Input = Duration.zero,
) =>
  Layer.effect(
    ThreadArchive,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const catalog = yield* ThreadCatalog
      const execution = yield* ThreadExecution
      const worktrees = yield* WorktreeReclaim
      const scope = yield* Effect.scope

      const coordinator = (id: ThreadId) =>
        coordinatorThread(id).pipe(Effect.provideService(ThreadCatalog, catalog))

      const retryWithoutWorker = <E extends { readonly threadId: ThreadId }>(
        parent: ThreadId,
        error: E,
      ) =>
        error.threadId === parent
          ? Effect.fail(error)
          : catalog
              .find(error.threadId)
              .pipe(
                Effect.flatMap((found) =>
                  Option.isSome(found) && isWorker(found.value)
                    ? Effect.fail(error)
                    : Effect.succeed(false),
                ),
              )

      const archiveWithWorkers = (
        id: ThreadId,
        stopped: ReadonlySet<ThreadId>,
        condition: ArchiveCondition,
      ) =>
        Effect.gen(function* () {
          const chats = yield* catalog.sideChats.list(id)

          if (chats.some((chat) => !stopped.has(chat.id))) {
            return false
          }

          const members = yield* catalog.archives.withWorkers(id)
          const at = yield* Clock.currentTimeMillis

          const archive = Effect.gen(function* () {
            const thread = yield* catalog.find(id)

            const identity = Option.isSome(thread)
              ? yield* archivedCheckout(fs, thread.value)
              : null

            yield* catalog.archives.archive(id, at, identity, { ...condition, members })

            execution.changes.publishBoard({ departed: id })

            return true
          }).pipe(Effect.catchTag('ThreadMembersChanged', () => Effect.succeed(false)))

          return yield* withWorkerLocks(authority, id, members, archive)
        }).pipe(
          Effect.catchTags({
            ThreadLockError: (error) => retryWithoutWorker(id, error),
            ThreadSettingsOpenRun: (error) => retryWithoutWorker(id, error),
          }),
        )

      const commitArchive = (
        id: ThreadId,
        stopped: ReadonlySet<ThreadId>,
        condition: ArchiveCondition,
      ) =>
        lockedCatalogWrite(authority, id, archiveWithWorkers(id, stopped, condition)).pipe(
          Effect.provideService(ThreadCatalog, catalog),
        )

      const ensureCondition = (id: ThreadId, condition: ArchiveCondition) =>
        catalog.archives
          .ensureCondition(id, condition)
          .pipe(
            Effect.mapError(({ _tag }) =>
              _tag === 'ThreadDeletionChanged' ? failure('DeletionChanged') : unavailable(),
            ),
          )

      const archiveStopped = Effect.fnUntraced(function* (
        id: ThreadId,
        condition: ArchiveCondition = {},
      ) {
        yield* ensureCondition(id, condition)

        const stopped = yield* stopSideChats(catalog, execution, id)

        return yield* worktrees.exclusive(commitArchive(id, stopped, condition))
      })

      const releaseWorktrees = Effect.fnUntraced(function* (
        id: ThreadId,
        thread: Pick<SavedThread, 'cwd' | 'project'>,
      ) {
        const current = yield* catalog.find(id).pipe(Effect.orElseSucceed(Option.none))

        const cutoff = (yield* Clock.currentTimeMillis) - Duration.toMillis(cleanupDelay)

        if (
          Option.exists(current, ({ archivedAt }) => archivedAt !== null && archivedAt <= cutoff)
        ) {
          yield* execution.releaseTaskWorktrees(id)
        }

        return yield* worktrees.reclaim(thread)
      })

      const archive = (id: ThreadId, condition?: ArchiveCondition) =>
        Effect.gen(function* () {
          const thread = yield* coordinator(id)

          if (thread.archivedAt === null || condition?.source !== undefined) {
            const archived = yield* archiveStopped(id, condition).pipe(
              Effect.repeat({ until: (done) => done, times: 4 }),
            )

            if (!archived) {
              return yield* new WorkspaceError({ reason: 'Busy' })
            }
          }

          yield* catalog.archives
            .withWorkers(id)
            .pipe(Effect.flatMap(execution.closeCommandSessions), Effect.mapError(unavailable))

          return yield* releaseWorktrees(id, thread).pipe(
            Effect.delay(cleanupDelay),
            Effect.forkIn(scope),
          )
        })

      const unarchive = (id: ThreadId, confirmed?: ConfirmedTeam) =>
        Effect.gen(function* () {
          const thread = yield* coordinator(id)

          if (thread.archivedAt === null) {
            return
          }

          yield* worktrees
            .restore({ ...thread, id }, catalog.archives.unarchive(id, confirmed), confirmed)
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
              ? unarchive(id).pipe(
                  Effect.mapError((error) =>
                    error.reason === 'InvalidSettings' ? failure('Archived') : error,
                  ),
                )
              : Effect.void,
          ),
        )

      return ThreadArchive.of({ archive, unarchive, reopen })
    }),
  )
