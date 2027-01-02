import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import type { RoomQueries } from '../app-room-queries.ts'
import type { WatchedWorkspace } from './services/WorkspaceClient.ts'

export type WorkspaceResult = AsyncResult.AsyncResult<typeof WatchedWorkspace.Type, WorkspaceError>

export const isReconnecting = (workspace: WorkspaceResult) =>
  AsyncResult.isSuccess(workspace) && workspace.value.reconnecting === true

export const roomReconnecting = ({ workspace, room }: RoomQueries) =>
  isReconnecting(workspace) || (AsyncResult.isSuccess(room) && room.value.reconnecting === true)

export const connectedWorkspace = (workspace: WorkspaceResult) =>
  AsyncResult.isSuccess(workspace) && !workspace.value.preview && !workspace.value.reconnecting
    ? workspace
    : undefined

export const currentWorkspace = (workspace: WorkspaceResult) =>
  workspace.waiting ? undefined : connectedWorkspace(workspace)
