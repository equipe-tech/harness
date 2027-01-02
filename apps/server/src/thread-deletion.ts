import type { ThreadId } from '@harness/contracts/ids'
import {
  ThreadDeletion as ThreadDeletionImpact,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import type { InheritanceSummary, ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Schema } from 'effect'

import { jsonDigest } from './json-digest.ts'
import { catalogThread } from './project-folders.ts'
import { TraceRetention } from './server-trace.ts'
import { ensureNoOpenRun, stopSideChats } from './side-chat-stops.ts'
import { coordinatorThread, lockedCatalogWrite, withWorkerLocks } from './thread-archive.ts'
import { ThreadExecution } from './thread-execution.ts'
import { released } from './thread-stop.ts'
import { unavailable } from './workspace-unavailable.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

export class ThreadDeletion extends Context.Service<
  ThreadDeletion,
  {
    readonly impact: (id: ThreadId) => Effect.Effect<ThreadDeletionImpact, WorkspaceError>
    readonly remove: (
      id: ThreadId,
      confirmed: ThreadDeletionImpact,
    ) => Effect.Effect<WorktreeOutcome, WorkspaceError>
  }
>()('@harness/server/ThreadDeletion') {
  static readonly readOnly = Layer.succeed(ThreadDeletion, {
    impact: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    remove: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })
}

const inheritorOpenRun = () => new WorkspaceError({ reason: 'InheritorOpenRun' })

const sameDeletion = Schema.toEquivalence(ThreadDeletionImpact)

const keptOutcome = (worktree: ThreadDeletionImpact['worktree']): WorktreeOutcome =>
  worktree === null || worktree.state === 'Removable'
    ? { _tag: 'None' }
    : { _tag: 'Kept', path: worktree.path, reason: worktree.state }

export const threadDeletionLayer = (authority: ThreadAuthority) =>
  Layer.effect(
    ThreadDeletion,
    Effect.gen(function* () {
      const catalog = yield* ThreadCatalog
      const execution = yield* ThreadExecution
      const worktrees = yield* WorktreeReclaim
      const retention = yield* TraceRetention

      const coordinator = (id: ThreadId) =>
        coordinatorThread(id).pipe(Effect.provideService(ThreadCatalog, catalog))

      const impactOf = (id: ThreadId) =>
        Effect.gen(function* () {
          const members = yield* catalog.deletions.snapshot(id).pipe(Effect.mapError(unavailable))
          const chats = yield* catalog.sideChats.list(id).pipe(Effect.mapError(unavailable))
          const isChat = (member: ThreadId) => chats.some((chat) => chat.id === member)

          const unplaced =
            members.length === 0 &&
            (yield* catalog.deletions.failedStart(id).pipe(Effect.mapError(unavailable)))

          const { worktree, pending } = unplaced
            ? { worktree: null, pending: null }
            : yield* worktrees.planDiscard(
                yield* coordinator(id),
                members.map((member) => member.id),
              )

          const confirmed = members.map((member) =>
            isChat(member.id) ? { id: member.id } : member,
          )

          const ended = yield* catalog.deletions.endedRoom(id).pipe(Effect.mapError(unavailable))
          const room = ended?.posts ? ended : undefined

          const revision = jsonDigest(
            room ? [id, confirmed, pending, room] : [id, confirmed, pending],
          )

          const impact: ThreadDeletionImpact = {
            revision,
            workers: Math.max(0, members.length - chats.length - 1),
            ...(chats.length > 0 && { sideChats: chats.length }),
            ...(room && { room: { id: room.id, name: room.name, posts: room.posts } }),
            worktree,
          }

          return { members, chats, impact, pending, unplaced, room }
        })

      const impact = (id: ThreadId) => impactOf(id).pipe(Effect.map(({ impact }) => impact))

      const confirmedImpact = (id: ThreadId, confirmed: ThreadDeletionImpact) =>
        impactOf(id).pipe(
          Effect.filterOrFail(
            ({ impact }) => sameDeletion(impact, confirmed),
            () => new WorkspaceError({ reason: 'DeletionChanged' }),
          ),
        )

      const ensureInheritorsIdle = (id: ThreadId) =>
        catalog.deletions
          .ensureInheritorsIdle(id)
          .pipe(
            Effect.mapError(({ _tag }) =>
              _tag === 'ThreadInheritorOpenRun' ? inheritorOpenRun() : unavailable(),
            ),
          )

      const summarize = (reader: ThreadId) =>
        Effect.flatMap(catalogThread(catalog, reader), (thread) =>
          execution.summarizeInheritance(reader, thread),
        )

      const unsummarized = (id: ThreadId) =>
        catalog.sideChats.unsummarizedInheritors(id).pipe(Effect.mapError(unavailable))

      const prepareRemoval = Effect.fnUntraced(function* (
        id: ThreadId,
        confirmed: ThreadDeletionImpact,
        reserve: ReturnType<typeof catalog.deletions.reserveDeparture>,
      ) {
        const { chats, unplaced } = yield* confirmedImpact(id, confirmed)

        if (unplaced) {
          return []
        }

        yield* ensureNoOpenRun(catalog, id)

        yield* ensureInheritorsIdle(id)

        yield* reserve

        if (chats.length > 0) {
          yield* stopSideChats(catalog, execution, id)
        }

        const readers = yield* unsummarized(id)

        if (readers.length > 0) {
          yield* confirmedImpact(id, confirmed)

          yield* ensureNoOpenRun(catalog, id)

          yield* ensureInheritorsIdle(id)

          yield* Effect.forEach(readers, execution.releasePausedRun, { discard: true })
        }

        return readers
      })

      const commitRemoval = (
        id: ThreadId,
        confirmed: ThreadDeletionImpact,
        summaries: ReadonlyArray<InheritanceSummary>,
      ) =>
        Effect.gen(function* () {
          const { members, impact, pending, room } = yield* confirmedImpact(id, confirmed)

          const removed = yield* lockedCatalogWrite(
            authority,
            id,
            withWorkerLocks(
              authority,
              id,
              members.map((member) => member.id),
              catalog.deletions
                .remove(
                  id,
                  members,
                  pending,
                  summaries,
                  room && { group: room.group, room: room.id, sequence: room.posts },
                )
                .pipe(Effect.catchTag('ThreadInheritorChanged', () => Effect.succeed(undefined))),
            ),
          ).pipe(Effect.provideService(ThreadCatalog, catalog))

          if (removed === undefined) {
            return undefined
          }

          execution.changes.publishBoard({ departed: id })

          for (const deleted of removed) {
            execution.changes.startup.forget(deleted)
          }

          for (const summary of summaries) {
            execution.changes.publish(summary.id, 'Durable')
          }

          yield* execution.closeCommandSessions(removed)

          yield* execution.releaseTaskWorktrees(id)

          yield* retention.forgetThreads(removed)

          return pending === null ? keptOutcome(impact.worktree) : yield* worktrees.discard(pending)
        }).pipe(worktrees.exclusive)

      const removeOnce = Effect.fnUntraced(function* (
        id: ThreadId,
        confirmed: ThreadDeletionImpact,
        readers: ReadonlyArray<ThreadId>,
      ) {
        return yield* withWorkerLocks(
          authority,
          id,
          readers,
          Effect.gen(function* () {
            const summaries = yield* Effect.forEach(readers, summarize)

            return yield* commitRemoval(
              id,
              confirmed,
              summaries.filter((summary) => summary !== undefined),
            )
          }),
        ).pipe(
          Effect.catchTag('ThreadLockError', ({ reason }) =>
            reason === 'Busy' ? Effect.succeed(undefined) : Effect.fail(unavailable()),
          ),
        )
      })

      const remove = Effect.fnUntraced(function* (id: ThreadId, confirmed: ThreadDeletionImpact) {
        const reserve = yield* Effect.cached(catalog.deletions.reserveDeparture(id))

        return yield* prepareRemoval(id, confirmed, reserve).pipe(
          Effect.flatMap((readers) => removeOnce(id, confirmed, readers)),
          Effect.repeat({ ...released, until: (outcome) => outcome !== undefined }),
          Effect.flatMap((outcome) =>
            outcome === undefined ? Effect.fail(inheritorOpenRun()) : Effect.succeed(outcome),
          ),
        )
      }, Effect.scoped)

      return ThreadDeletion.of({ impact, remove })
    }),
  )
