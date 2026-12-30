import type { Workspace } from '@harness/contracts/workspace-rpc'

import type { RoomLoss } from './room-panel.ts'

export const endedRooms = (
  _workspace: Workspace,
  _request: RoomLoss['edit']['request'],
): RoomLoss['rooms'] => []
