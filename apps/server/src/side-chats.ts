import type { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ThreadId } from '@harness/contracts/ids'
import type { ChangeSideChat, SideChatChange, StartSideChat } from '@harness/contracts/side-chat'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { isWorker, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import type { SavedThread, ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Clock, Context, Effect, Fiber, Layer, Option, RcMap, Semaphore } from 'effect'

import { catalogThread } from './project-folders.ts'
import { TraceRetention } from './server-trace.ts'
import { makeSideChatStart } from './side-chat-start.ts'
import { ensureNoOpenRun } from './side-chat-stops.ts'
import { lockedCatalogWrite } from './thread-archive.ts'
import { ThreadExecution } from './thread-execution.ts'
import { readOnly, unavailable } from './workspace-unavailable.ts'

export class SideChats extends Context.Service<
  SideChats,
  {
    readonly start: (request: StartSideChat) => Effect.Effect<ThreadId, WorkspaceError>
    readonly change: (request: ChangeSideChat) => Effect.Effect<void, WorkspaceError>
    readonly remove: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
    readonly resume: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
    readonly send: <A>(
      id: ThreadId,
      submit: Effect.Effect<A, WorkspaceError>,
    ) => Effect.Effect<A, WorkspaceError>
  }
>()('@harness/server/SideChats') {
  static readonly readOnly = Layer.succeed(SideChats, {
    start: readOnly,
    change: readOnly,
    remove: readOnly,
    resume: () => Effect.void,
    send: (_id, submit) => submit,
  })
}

const requireSideChat = (thread: SavedThread) =>
  thread.sideChat === null
    ? Effect.fail(
        new WorkspaceError({ reason: isWorker(thread) ? 'WorkerThread' : 'InvalidInput' }),
      )
    : Effect.void

const alreadyOpened = ({ coordinator, inherited }: SavedThread, change: SideChatChange) =>
  change._tag === 'OpenAsThread' && coordinator === null && inherited !== null

export const sideChatsLayer = <E>(
  database: string,
  authority: ThreadAuthority,
  providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
) =>
  Layer.effect(
    SideChats,
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const catalog = yield* ThreadCatalog
      const execution = yield* ThreadExecution
      const retention = yield* TraceRetention
      const turns = yield* RcMap.make({ lookup: (_id: ThreadId) => Semaphore.make(1) })
      const { sideChats, deletions } = catalog

      const { start, discardUnsent } = makeSideChatStart({
        database,
        authority,
        providers,
        catalog,
        execution,
      })

      const inTurn = <A, F>(id: ThreadId, work: Effect.Effect<A, F>) =>
        RcMap.get(turns, id).pipe(
          Effect.flatMap((turn) => turn.withPermit(work)),
          Effect.scoped,
          Effect.forkIn(scope, { startImmediately: true }),
          Effect.flatMap(Fiber.join),
        )

      const published = (id: ThreadId) =>
        Effect.sync(() => execution.changes.publish(id, 'Interactive'))

      const idleWrite = <A>(id: ThreadId, write: Parameters<typeof lockedCatalogWrite<A>>[2]) =>
        lockedCatalogWrite(
          authority,
          id,
          Effect.andThen(catalog.ensureSettingsEditable(id), write),
        ).pipe(Effect.provideService(ThreadCatalog, catalog))

      const apply = Effect.fnUntraced(function* (id: ThreadId, change: SideChatChange) {
        switch (change._tag) {
          case 'Finish': {
            yield* execution.stop(id)

            const at = yield* Clock.currentTimeMillis

            return yield* idleWrite(id, sideChats.finish(id, at))
          }
          case 'Reopen':
            return yield* sideChats.reopen(id).pipe(Effect.mapError(unavailable))
          case 'SetAccess':
            yield* ensureNoOpenRun(catalog, id)

            return yield* idleWrite(id, sideChats.setAccess(id, change.access))
          case 'OpenAsThread':
            yield* ensureNoOpenRun(catalog, id)

            return yield* idleWrite(id, sideChats.openAsThread(id))
        }
      })

      const change = Effect.fnUntraced(function* ({ id, change: requested }: ChangeSideChat) {
        const thread = yield* catalogThread(catalog, id)

        if (alreadyOpened(thread, requested)) {
          return
        }

        yield* requireSideChat(thread)

        if (thread.archivedAt !== null) {
          return yield* new WorkspaceError({ reason: 'Archived' })
        }

        if (requested._tag === 'SetAccess' && thread.sideChat?.access === requested.access) {
          return
        }

        yield* apply(id, requested)

        yield* published(id)
      })

      const remove = Effect.fnUntraced(function* (id: ThreadId) {
        const found = yield* catalog.find(id).pipe(Effect.mapError(unavailable))

        if (Option.isNone(found)) {
          return
        }

        yield* requireSideChat(found.value)

        yield* execution.stop(id)

        const members = yield* deletions.snapshot(id).pipe(Effect.mapError(unavailable))
        const removed = yield* idleWrite(id, deletions.remove(id, members, null))

        yield* execution.closeCommandSessions(removed)

        yield* retention.forgetThreads(removed)

        yield* published(id)
      })

      const resume = Effect.fnUntraced(function* (id: ThreadId) {
        const thread = Option.getOrUndefined(
          yield* catalog.find(id).pipe(Effect.mapError(unavailable)),
        )

        if (thread?.archivedAt === null && typeof thread.sideChat?.finishedAt === 'number') {
          yield* sideChats.reopen(id).pipe(Effect.mapError(unavailable))
        }
      })

      const send = <A>(id: ThreadId, submit: Effect.Effect<A, WorkspaceError>) =>
        catalog.find(id).pipe(
          Effect.mapError(unavailable),
          Effect.flatMap((found) =>
            Option.isSome(found) && found.value.sideChat !== null ? inTurn(id, submit) : submit,
          ),
        )

      yield* sideChats.unsent.pipe(
        Effect.flatMap(Effect.forEach((id) => inTurn(id, discardUnsent(id)), { discard: true })),
        Effect.catch((error) =>
          Effect.logWarning('Could not read side chats without a message.', { error }),
        ),
        Effect.forkIn(scope),
      )

      return SideChats.of({
        start: (request) => inTurn(request.id, start(request)),
        change: (request) => inTurn(request.id, change(request)),
        remove: (id) => inTurn(id, remove(id)),
        resume,
        send,
      })
    }),
  )
