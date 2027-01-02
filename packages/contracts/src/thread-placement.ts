import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { GroupThreads, ThreadGroup } from './coordination.ts'
import { ThreadId } from './ids.ts'
import { RoomFailure } from './room.ts'

export const PlacementSide = Schema.Literals(['Above', 'Below'])

export type PlacementSide = typeof PlacementSide.Type

export const PlaceThreads = Schema.Struct({
  project: GroupThreads.fields.project,
  deletesRooms: GroupThreads.fields.deletesRooms,
  confirmsTeam: GroupThreads.fields.confirmsTeam,
  expectedMemberships: Schema.requiredKey(GroupThreads.fields.expectedMemberships),
  group: Schema.optionalKey(Schema.NullOr(ThreadGroup.fields.id)),
  anchor: ThreadId,
  side: PlacementSide,
})

export const joinsGroup = ({ group, expectedMemberships }: typeof PlaceThreads.Type) =>
  group !== undefined && expectedMemberships.some((member) => member.group !== group)

export const ThreadPositions = Schema.Array(
  Schema.Struct({ thread: ThreadId, position: Schema.Finite }),
)

export const placementRpc = Rpc.make('PlaceThreads', {
  payload: PlaceThreads,
  success: ThreadPositions,
  error: RoomFailure,
})
