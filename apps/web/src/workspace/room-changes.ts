import { AsyncResult } from 'effect/reactivity'

import type { RoomQueries } from '../app-room-queries.ts'
import type { AppModel } from '../app-state.ts'
import { roomReconnecting } from './components/RoomMembers.ts'
import { roomMembers } from './room-members.ts'
import { onScreenRoom, roomKey } from './room-panel.ts'
import type { RoomPanel } from './room-panel.ts'
import type { WatchedRoom } from './services/RoomWatch.ts'
import { connectedWorkspace } from './workspace-connection.ts'

type RoomChange = RoomPanel['changes'][string]

export const blocksRoom = (change: RoomChange | undefined, page: WatchedRoom | undefined) => {
  if (!change || change.error !== null) {
    return false
  }

  if (!page) {
    return true
  }

  const { action } = change

  return action._tag === 'TurnOn'
    ? page._tag === 'Off'
    : page._tag === 'Opened' && page.room === action.room
}

export const changeableRoom = (model: AppModel, queries: RoomQueries, key: string) => {
  const { room } = queries
  const workspace = connectedWorkspace(queries.workspace)
  const target = onScreenRoom(model)

  if (!target || roomKey(target) !== key || !AsyncResult.isSuccess(room) || room.waiting) {
    return undefined
  }

  if (
    workspace?.value.rooms === undefined ||
    roomReconnecting(queries) ||
    !roomMembers(workspace.value.threads, target, model.archives).length
  ) {
    return undefined
  }

  return blocksRoom(model.rooms.changes[key], room.value) ? undefined : { target, page: room.value }
}
