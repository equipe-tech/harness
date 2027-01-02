import type { RoomSummary } from '@harness/contracts/room'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import type { Scope } from 'effect'
import type { HttpClient } from 'effect/http'
import { AsyncResult } from 'effect/reactivity'
import type { View } from 'effect/ui'

import type { MentionSources } from './app-commands.ts'
import type { PageQueries } from './app-pull-request-page-view.ts'
import type { RoomQueries } from './app-room-queries.ts'
import { openThread } from './app-sheet.ts'
import type { H, ThreadResult } from './app-sheet.ts'
import { channelControls, roomTabs } from './app-shell.ts'
import type { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { boardPanel } from './workspace/components/BoardPanel.ts'
import { channelTabs } from './workspace/components/PanelTabs.ts'
import { roomDialog } from './workspace/components/RoomDialog.ts'
import { roomReconnecting } from './workspace/components/RoomMembers.ts'
import { roomEntry } from './workspace/components/RoomOpener.ts'
import { roomPanel } from './workspace/components/RoomPanel.ts'
import { roomMembers } from './workspace/room-members.ts'
import { onScreenChannel, onScreenRoom, roomKey } from './workspace/room-panel.ts'

export type RoomPart = View.Input<typeof AppMessage.Type, HttpClient.HttpClient | Scope.Scope>

export type RoomView = {
  readonly key: string
  readonly target: RoomSummary
  readonly workspace: Workspace
  readonly members: ReadonlyArray<ThreadSummary>
  readonly state: AppModel
  readonly queries: RoomQueries
  readonly reconnecting: boolean
}

type DockQueries = RoomQueries &
  MentionSources & {
    readonly sideChat: ThreadResult
    readonly pullRequestDetail: PageQueries['detail']
    readonly checkoutFiles: PageQueries['checkoutFiles']
    readonly diffFiles: PageQueries['diffFiles']
  }

const roomView = (state: AppModel, queries: RoomQueries): RoomView | undefined => {
  const target = onScreenChannel(state)

  if (!target || !AsyncResult.isSuccess(queries.workspace)) {
    return undefined
  }

  const workspace = queries.workspace.value

  return {
    key: roomKey(target),
    target,
    workspace,
    members: roomMembers(workspace.threads, target, state.archives),
    state,
    queries,
    reconnecting: roomReconnecting(queries),
  }
}

const tabs = (h: H, view: RoomView, queries: DockQueries) => {
  const { workspace, thread, sideChat, pullRequestDetail, diffFiles, checkoutFiles } = queries
  const { state, members, target } = view
  const coordinator = openThread(thread, state.selected)
  const controls = channelControls(view.workspace.rooms, target, state)

  if (
    state.composing ||
    !coordinator ||
    !AsyncResult.isSuccess(workspace) ||
    !members.some(({ id }) => id === coordinator.id) ||
    !roomEntry(workspace.value.rooms, target)?.on
  ) {
    return controls.board && channelTabs(h, controls, state.workerPanel.view)
  }

  return roomTabs(
    controls,
    h,
    workspace,
    thread,
    sideChat,
    coordinator,
    state,
    { detail: pullRequestDetail, diffFiles, checkoutFiles },
    queries,
  )
}

export const roomDock = (h: H, state: AppModel, queries: DockQueries) => {
  const view = roomView(state, queries)

  if (!view) {
    return undefined
  }

  const panel = state.workerPanel.view === 'Board' ? boardPanel : roomPanel

  return panel(h, view, tabs(h, view, queries))
}

export const roomOffDialog = (h: H, state: AppModel, queries: RoomQueries): RoomPart => {
  const view = onScreenRoom(state) && roomView(state, queries)

  return view && roomDialog(h, view)
}
