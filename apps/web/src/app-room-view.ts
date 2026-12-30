import type { RoomSummary } from '@harness/contracts/room'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import type { Scope } from 'effect'
import type { HttpClient } from 'effect/http'
import { AsyncResult } from 'effect/reactivity'
import type { View } from 'effect/ui'

import type { RoomQueries } from './app-room-queries.ts'
import type { H } from './app-sheet.ts'
import type { AppMessage, AppModel } from './app-state.ts'
import { roomPanel } from './workspace/components/RoomPanel.ts'
import { roomMembers } from './workspace/room-members.ts'
import { onScreenRoom, roomKey } from './workspace/room-panel.ts'

export type RoomPart = View.Input<typeof AppMessage.Type, HttpClient.HttpClient | Scope.Scope>

export type RoomView = {
  readonly key: string
  readonly target: RoomSummary
  readonly workspace: Workspace
  readonly members: ReadonlyArray<ThreadSummary>
  readonly state: AppModel
  readonly queries: RoomQueries
}

export const roomDock = (h: H, state: AppModel, queries: RoomQueries) => {
  const target = onScreenRoom(state)

  if (!target || !AsyncResult.isSuccess(queries.workspace)) {
    return undefined
  }

  const workspace = queries.workspace.value

  return roomPanel(h, {
    key: roomKey(target),
    target,
    workspace,
    members: roomMembers(workspace.threads, target, state.archives),
    state,
    queries,
  })
}

export const roomOffDialog = (_h: H, _state: AppModel, _queries: RoomQueries): RoomPart => undefined
