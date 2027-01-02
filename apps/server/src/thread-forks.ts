import { responseForkPoint } from '@harness/agent-loop/fork-point'
import type { ThreadId } from '@harness/contracts/ids'
import type { ForkThread, InheritedConversation } from '@harness/contracts/thread-fork'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Option } from 'effect'

import { inheritedConversation, inheritedEvents } from './inherited-conversation.ts'
import { catalogThread, listedProject } from './project-folders.ts'
import { savedEvents } from './thread-attempt.ts'
import { ThreadExecution } from './thread-execution.ts'
import { readOnly, unavailable } from './workspace-unavailable.ts'

export class ThreadForks extends Context.Service<
  ThreadForks,
  {
    readonly fork: (request: ForkThread) => Effect.Effect<ThreadId, WorkspaceError>
    readonly inherited: (id: ThreadId) => Effect.Effect<InheritedConversation, WorkspaceError>
  }
>()('@harness/server/ThreadForks') {
  static readonly readOnly = Layer.succeed(ThreadForks, {
    fork: readOnly,
    inherited: () => Effect.succeed([]),
  })
}

const invalid = () => new WorkspaceError({ reason: 'InvalidInput' })

export const threadForksLayer = (database: string) => {
  const events = (id: ThreadId) => savedEvents(database, id).pipe(Effect.mapError(unavailable))

  return Layer.effect(
    ThreadForks,
    Effect.gen(function* () {
      const catalog = yield* ThreadCatalog
      const execution = yield* ThreadExecution

      const find = (id: ThreadId) => catalog.find(id).pipe(Effect.mapError(unavailable))

      const linkOf = (id: ThreadId) =>
        Effect.map(find(id), (found) =>
          Option.match(found, {
            onNone: () => undefined,
            onSome: ({ inherited }) => inherited,
          }),
        )

      const inheritedLink = Effect.fnUntraced(function* (
        { inherited }: SavedThread,
        source: ThreadId,
      ) {
        let link: SavedThread['inherited'] | undefined = inherited

        while (link && link.from !== source) {
          link = yield* linkOf(link.from)
        }

        return link ?? (yield* invalid())
      })

      const repeats = Effect.fnUntraced(function* (
        { coordinator, inherited }: SavedThread,
        { thread, response }: ForkThread,
      ) {
        if (coordinator !== null || !inherited?.forked) {
          return false
        }

        if (response === undefined) {
          return inherited.from !== thread
        }

        return (
          inherited.from === response.thread &&
          responseForkPoint(yield* events(response.thread), response.sequence) === inherited.through
        )
      })

      const pointOf = Effect.fnUntraced(function* (
        { thread: id, response }: ForkThread,
        thread: SavedThread,
      ) {
        if (response === undefined) {
          return thread.inherited ?? (yield* invalid())
        }

        const history = yield* events(response.thread)

        const visible =
          response.thread === id
            ? history
            : inheritedEvents(history, (yield* inheritedLink(thread, response.thread)).through)

        const through = responseForkPoint(visible, response.sequence)

        return through === undefined ? yield* invalid() : { from: response.thread, through }
      })

      const sourceThread = Effect.fnUntraced(function* (id: ThreadId) {
        const thread = yield* catalogThread(catalog, id)

        if (thread.coordinator !== null) {
          return yield* new WorkspaceError({ reason: 'WorkerThread' })
        }

        if (thread.archivedAt !== null) {
          return yield* new WorkspaceError({ reason: 'Archived' })
        }

        yield* listedProject(catalog, thread.project ?? thread.cwd)

        return thread
      })

      const fork = Effect.fnUntraced(function* (request: ForkThread) {
        const { id, title } = request
        const existing = yield* find(id)

        if (Option.isSome(existing)) {
          return (yield* repeats(existing.value, request)) ? id : yield* invalid()
        }

        const thread = yield* sourceThread(request.thread)
        const { from, through } = yield* pointOf(request, thread)

        yield* catalog.forks.create({ id, thread: request.thread, from, through, title }).pipe(
          Effect.mapError((error) => {
            if (error._tag !== 'ThreadForkRefused') {
              return unavailable()
            }

            return error.reason === 'IdConflict'
              ? invalid()
              : new WorkspaceError({ reason: 'NotFound' })
          }),
        )

        execution.changes.publish(id, 'Interactive')

        return id
      })

      return ThreadForks.of({
        fork: (request) => execution.inTurn(request.id, fork(request)),
        inherited: (id) => inheritedConversation({ linkOf, events }, id),
      })
    }),
  )
}
