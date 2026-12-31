import type { ThreadId } from '@harness/contracts/ids'
import { RoomFailure } from '@harness/contracts/room'
import { PlaceThreads as Placement, ThreadPositions } from '@harness/contracts/thread-placement'
import type { PlacementSide } from '@harness/contracts/thread-placement'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { Command } from 'effect/ui'

import { requireRoomSupport } from './room-commands.ts'
import { WorkspaceClient } from './services/WorkspaceClient.ts'
import { selectableThread } from './sidebar-selection.ts'
import { ThreadWriteOrder } from './thread-write-order.ts'

export class PlaceThreads extends Command.Service<PlaceThreads>()('workspace/PlaceThreads', {
  args: Placement.fields,
  success: ThreadPositions,
  error: RoomFailure,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient
      const inOrder = yield* ThreadWriteOrder

      return (request) =>
        client
          .PlaceThreads(request)
          .pipe(
            requireRoomSupport,
            inOrder([...request.expectedMemberships.map(({ thread }) => thread), request.anchor]),
          )
    }),
  ).pipe(Layer.provide(ThreadWriteOrder.layer))
}

type Sections = ReadonlyArray<{ readonly threads: ReadonlyArray<ThreadSummary> }>

export const threadNeighbors = (
  sections: Sections,
  { id, pinnedAt }: ThreadSummary,
): Readonly<Record<PlacementSide, ThreadId | undefined>> => {
  const section = sections.find(({ threads }) => threads.some((row) => row.id === id))

  const listed = (section?.threads ?? []).filter(
    (row) => selectableThread(row) && (row.pinnedAt === undefined) === (pinnedAt === undefined),
  )

  const index = listed.findIndex((row) => row.id === id)

  return {
    Above: index > 0 ? listed[index - 1]?.id : undefined,
    Below: index < 0 ? undefined : listed[index + 1]?.id,
  }
}

export type NeighborSides = PlacementSide | 'Both' | 'None'

export const neighborSides = (sections: Sections, thread: ThreadSummary): NeighborSides => {
  const { Above, Below } = threadNeighbors(sections, thread)

  if (Above !== undefined) {
    return Below === undefined ? 'Above' : 'Both'
  }

  return Below === undefined ? 'None' : 'Below'
}
