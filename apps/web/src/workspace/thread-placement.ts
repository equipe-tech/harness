import type { ThreadId } from '@harness/contracts/ids'
import { PlaceThreads as Placement, ThreadPositions } from '@harness/contracts/thread-placement'
import type { PlacementSide } from '@harness/contracts/thread-placement'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Command } from 'effect/ui'

import { requireServerSupport, WorkspaceClient } from './services/WorkspaceClient.ts'
import { selectableThread } from './sidebar-selection.ts'

export class PlaceThreads extends Command.Service<PlaceThreads>()('workspace/PlaceThreads', {
  args: Placement.fields,
  success: ThreadPositions,
  error: WorkspaceError,
  mode: 'queue',
  group: ['project'],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.PlaceThreads(request)),
    ),
  )
}

export const threadNeighbors = (
  live: ReadonlyArray<ThreadSummary>,
  thread: ThreadSummary,
): Readonly<Record<PlacementSide, ThreadId | undefined>> => {
  const pinned = thread.pinnedAt !== undefined

  const listed = live.filter(
    (row) =>
      row.project === thread.project &&
      selectableThread(row) &&
      (row.pinnedAt !== undefined) === pinned &&
      (pinned || row.group?.id === thread.group?.id),
  )

  const index = listed.findIndex(({ id }) => id === thread.id)

  return {
    Above: index > 0 ? listed[index - 1]?.id : undefined,
    Below: index < 0 ? undefined : listed[index + 1]?.id,
  }
}

export type NeighborSides = PlacementSide | 'Both' | 'None'

export const neighborSides = (
  live: ReadonlyArray<ThreadSummary>,
  thread: ThreadSummary,
): NeighborSides => {
  const { Above, Below } = threadNeighbors(live, thread)

  if (Above !== undefined) {
    return Below === undefined ? 'Above' : 'Both'
  }

  return Below === undefined ? 'None' : 'Below'
}
