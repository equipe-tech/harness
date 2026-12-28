import type { ThreadId } from '@harness/contracts/ids'
import { Option, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Subscription } from 'effect/ui'

import { activeOutbox } from './app-draft-outbox.ts'
import { listedThread } from './app-queries.ts'
import type { AppScope, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import { unsentSide } from './workspace/side-start.ts'
import { hasParent, isSideChat } from './workspace/thread-summary.ts'
import { shownSideChat } from './workspace/worker-panel.ts'
import {
  connectedWorkspace,
  currentWorkspace,
  isReconnecting,
} from './workspace/workspace-connection.ts'

const linked = ({ model, props, queries: { workspace } }: AppScope) => {
  const id = model.composing ? null : (model.selected ?? props.selected)
  const row = listedThread(workspace, id)

  return (
    row !== undefined &&
    isSideChat(row) &&
    Subscription.make(
      `side-chat-${row.id}`,
      Stream.make(AppMessage.FollowedSideChat({ id: row.id })),
    )
  )
}

const promoted = ({ model, queries: { workspace } }: AppScope) => {
  const row = listedThread(workspace, model.sideChats.promoted?.id ?? null)

  return (
    row !== undefined &&
    !hasParent(row) &&
    Subscription.make(
      `promoted-${row.id}`,
      Stream.make(AppMessage.ListedPromotedThread({ id: row.id })),
    )
  )
}

type HeldStart = NonNullable<ReturnType<typeof activeOutbox>>

const promotes = ({ sideChats }: AppScope['model'], id: ThreadId) =>
  sideChats.promoted?.id === id || sideChats.changes[id]?.change._tag === 'OpenAsThread'

const isLost = ({ model, queries: { workspace } }: AppScope, id: ThreadId) => {
  const side = model.drafts[id]?.side
  const row = listedThread(workspace, id)

  if (row === undefined) {
    return !side || side.gone === true
  }

  return !isSideChat(row) && !promotes(model, id)
}

const lost = (scope: AppScope) => {
  const shown = shownSideChat(scope.model.workerPanel)

  return (
    shown !== null &&
    AsyncResult.isSuccess(scope.queries.workspace) &&
    isLost(scope, shown.id) &&
    Subscription.make(
      `lost-side-${shown.id}`,
      Stream.make(AppMessage.LostSideChat({ id: shown.id })),
    )
  )
}

const refused = ({ sideChat = AsyncResult.initial() }: AppScope['queries']) =>
  Option.getOrUndefined(AsyncResult.error(sideChat))?.reason === 'NotFound'

const missed = ({ model, queries }: AppScope) => {
  const shown = shownSideChat(model.workerPanel)

  if (shown === null || !refused(queries) || !connectedWorkspace(queries.workspace)) {
    return false
  }

  const { id } = shown
  const side = model.drafts[id]?.side

  return (
    side?.started === true &&
    !side.gone &&
    listedThread(queries.workspace, id) === undefined &&
    Subscription.make(`missed-side-${id}`, Stream.make(AppMessage.MissedSideChat({ id })))
  )
}

const pendingStarts = ({ model, queries: { workspace, sideChat } }: AppScope) => {
  const connected = connectedWorkspace(workspace)

  if (connected === undefined) {
    return []
  }

  return connected.value.threads
    .filter((row) => {
      const { id } = row
      const side = model.drafts[id]?.side
      const loaded = sideChat && AsyncResult.isSuccess(sideChat) && sideChat.value.id === id

      return (
        side &&
        (side.started || !isSideChat(row)) &&
        (loaded || shownSideChat(model.workerPanel)?.id !== id)
      )
    })
    .map(({ id }) =>
      Subscription.make(`listed-side-${id}`, Stream.make(AppMessage.ListedSideChat({ id }))),
    )
}

const resumed = (workspace: WorkspaceResult, id: ThreadId, outbox: HeldStart) =>
  outbox.disconnected &&
  !outbox.sending &&
  currentWorkspace(workspace) !== undefined &&
  listedThread(workspace, id) === undefined &&
  Subscription.make(
    `reconnected-side-${id}-${outbox.inputId}`,
    Stream.make(AppMessage.ResumedSideChat({ id, inputId: outbox.inputId })),
  )

const dropped = (id: ThreadId, { disconnected, inputId }: HeldStart) =>
  !disconnected &&
  Subscription.make(
    `disconnected-side-${id}-${inputId}`,
    Stream.make(AppMessage.DisconnectedDraft({ id, inputId })),
  )

const heldStarts = ({ model, queries: { workspace } }: AppScope) =>
  Object.values(model.drafts).map(({ side, submission }) => {
    const id = unsentSide(side) && submission?.input.id
    const outbox = id && activeOutbox(model, id)

    if (!outbox) {
      return false
    }

    return isReconnecting(workspace) ? dropped(id, outbox) : resumed(workspace, id, outbox)
  })

export const sideChatSubscriptions = (scope: AppScope) => [
  linked(scope),
  promoted(scope),
  lost(scope),
  ...pendingStarts(scope),
  missed(scope),
  ...heldStarts(scope),
]
