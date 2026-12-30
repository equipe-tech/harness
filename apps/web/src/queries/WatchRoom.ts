import { RoomSummary } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Query } from 'effect/ui'

import { RoomWatch, WatchedRoom } from '../workspace/services/RoomWatch.ts'

export class WatchRoom extends Query.StreamService<WatchRoom>()('workspace/WatchRoom', {
  args: RoomSummary.fields,
  success: WatchedRoom,
  error: WorkspaceError,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(RoomWatch)
}
