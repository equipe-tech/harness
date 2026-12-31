import { forkPoint } from '@harness/agent-loop/fork-point'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ThreadId } from '@harness/contracts/ids'
import type { StartSideChat } from '@harness/contracts/side-chat'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import type {
  SavedThread,
  SideChatRefused,
  ThreadAuthority,
  ThreadCatalog,
} from '@harness/thread-runtime/thread-runtime'
import { resolveModelSettings, resolveThreadAccount } from '@harness/thread-runtime/thread-settings'
import { Effect, Option } from 'effect'
import type { Layer } from 'effect'

import { catalogThread, listedProject } from './project-folders.ts'
import { savedEvents, savedReceipt } from './thread-attempt.ts'
import type { ThreadExecution } from './thread-execution.ts'
import { released } from './thread-stop.ts'
import { unavailable } from './workspace-unavailable.ts'

const refusals: Record<SideChatRefused['reason'], WorkspaceError['reason']> = {
  ParentMissing: 'NotFound',
  ParentArchived: 'Archived',
  ParentHasCoordinator: 'WorkerThread',
  IdConflict: 'InvalidInput',
  CaptainReadOnly: 'ReadOnly',
}

const firstInput = ({
  id,
  inputId,
  text,
  attachmentIds,
  mentions,
}: StartSideChat): SubmitThreadInput => ({
  id,
  inputId,
  text,
  attachmentIds: attachmentIds ?? [],
  ...(mentions !== undefined && { mentions }),
})

export const makeSideChatStart = <E>(options: {
  readonly database: string
  readonly authority: ThreadAuthority
  readonly providers: (cwd: string) => Layer.Layer<ModelProvider, E>
  readonly catalog: ThreadCatalog['Service']
  readonly execution: ThreadExecution['Service']
  readonly resume: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
}) => {
  const { database, authority, providers, catalog, execution, resume } = options

  const readyParent = Effect.fnUntraced(function* (id: ThreadId, access: StartSideChat['access']) {
    const parent = yield* catalogThread(catalog, id)

    if (parent.coordinator !== null) {
      return yield* new WorkspaceError({ reason: 'WorkerThread' })
    }

    if (parent.archivedAt !== null) {
      return yield* new WorkspaceError({ reason: 'Archived' })
    }

    if (parent.captain !== null && access === 'Edits') {
      return yield* new WorkspaceError({ reason: 'ReadOnly' })
    }

    yield* listedProject(catalog, parent.project ?? parent.cwd)

    return parent
  })

  const chosenSettings = (
    { model, thinking, speed, account, text, attachmentIds, mentions }: StartSideChat,
    parent: SavedThread,
  ) =>
    Effect.gen(function* () {
      const settings = yield* resolveModelSettings({ model, thinking, speed })
      const { models } = yield* ModelProvider

      yield* execution.validateSubmission(
        { text, attachmentIds: attachmentIds ?? [], mentions: mentions ?? [] },
        models.some(({ id, imageInput }) => id === settings.model && imageInput),
      )

      const chosen = yield* (
        account === undefined
          ? resolveThreadAccount(settings.model, parent.account, parent.model)
          : resolveThreadAccount(settings.model, account)
      ).pipe(Effect.mapError(() => new WorkspaceError({ reason: 'InvalidAccount' })))

      return { settings, account: chosen }
    }).pipe(
      Effect.provide(providers(parent.cwd)),
      Effect.scoped,
      Effect.mapError((error) =>
        error instanceof WorkspaceError ? error : new WorkspaceError({ reason: 'InvalidSettings' }),
      ),
    )

  const readParent = Effect.fnUntraced(function* (parent: ThreadId) {
    const read = savedEvents(database, parent).pipe(Effect.mapError(unavailable))
    let events = yield* read

    while (!authority.running.has(parent)) {
      const latest = yield* read

      if (latest.length === events.length) {
        return { events, live: false }
      }

      events = latest
    }

    return { events, live: true }
  })

  const create = Effect.fnUntraced(function* (request: StartSideChat) {
    const { id, parent, access } = request
    const thread = yield* readyParent(parent, access)
    const chosen = yield* chosenSettings(request, thread)
    const { events, live } = yield* readParent(parent)

    yield* catalog.sideChats
      .create({ id, parent, access, through: forkPoint(events, live), ...chosen })
      .pipe(
        Effect.mapError((error) =>
          error._tag === 'SideChatRefused'
            ? new WorkspaceError({ reason: refusals[error.reason] })
            : unavailable(),
        ),
      )
  })

  const discardUnsent = (id: ThreadId) =>
    authority
      .withOwnership(id, () =>
        Effect.gen(function* () {
          const members = yield* catalog.deletions.snapshot(id)

          if (members.length === 1 && members[0]?.sequence === 0) {
            yield* catalog.deletions.remove(id, members, null)
          }
        }),
      )
      .pipe(
        Effect.retry({
          ...released,
          while: (error) => error._tag === 'ThreadLockError' && error.reason === 'Busy',
        }),
        Effect.catch((error) =>
          Effect.logWarning('Could not remove a side chat without a message.', { id, error }),
        ),
        Effect.andThen(Effect.sync(() => execution.changes.publish(id, 'Interactive'))),
      )

  const received = Effect.fnUntraced(function* (request: StartSideChat, saved: SavedThread) {
    if (saved.inherited?.from !== request.parent) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    const receipt = yield* savedReceipt(database, firstInput(request))

    if (Option.isSome(receipt)) {
      return receipt.value.resume === undefined
    }

    const history = yield* savedEvents(database, request.id).pipe(Effect.mapError(unavailable))

    return history.length === 0 ? false : yield* new WorkspaceError({ reason: 'InvalidInput' })
  })

  const start = Effect.fnUntraced(function* (request: StartSideChat) {
    const { id } = request

    const saved = yield* catalog.find(id).pipe(Effect.mapError(unavailable))

    if (Option.isSome(saved) && saved.value.sideChat?.captain && request.access === 'Edits') {
      return yield* new WorkspaceError({ reason: 'ReadOnly' })
    }

    if (Option.isNone(saved)) {
      yield* create(request)
    } else if (yield* received(request, saved.value)) {
      return id
    } else {
      yield* resume(id)
    }

    yield* execution.submit(firstInput(request)).pipe(Effect.tapError(() => discardUnsent(id)))

    execution.changes.publish(id, 'Interactive')

    return id
  })

  return { start, discardUnsent }
}
