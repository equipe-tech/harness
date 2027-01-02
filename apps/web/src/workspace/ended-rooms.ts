import type { ThreadId } from '@harness/contracts/ids'
import type { Workspace } from '@harness/contracts/workspace-rpc'

import type { RoomLoss } from './room-panel.ts'
import { hasParent } from './thread-summary.ts'

type Request = RoomLoss['edit']['request']

const departures = (request: Request) => {
  if ('action' in request) {
    if (request.action === 'rename') {
      return undefined
    }

    if (request.action === 'ungroup') {
      return (group: string) => group === request.group
    }

    const moved = new Set(request.threads)

    return (group: string, id: ThreadId) =>
      moved.has(id) && !(request.action === 'add' && group === request.group)
  }

  if (request.group === undefined) {
    return undefined
  }

  const moved = new Set(request.expectedMemberships.map(({ thread }) => thread))

  return (group: string, id: ThreadId) => moved.has(id) && group !== request.group
}

export const endedRooms = ({ threads, rooms }: Workspace, request: Request): RoomLoss['rooms'] => {
  if (!rooms?.length) {
    return []
  }

  const leaves = departures(request)

  if (!leaves) {
    return []
  }

  const emptied = new Map<string, string>()
  const retained = new Set<string>()

  for (const row of threads) {
    const { group } = row

    if (!group || row.project !== request.project || row.starting || hasParent(row)) {
      continue
    }

    if (leaves(group.id, row.id)) {
      emptied.set(group.id, group.name)
    } else {
      retained.add(group.id)
    }
  }

  return rooms.flatMap(({ project, group }) => {
    const name = emptied.get(group)

    return project === request.project && name !== undefined && !retained.has(group)
      ? [{ group, name, room: null, posts: null }]
      : []
  })
}

export const deletedRooms = (rooms: RoomLoss['rooms']) =>
  rooms.flatMap(({ group, room, posts }) =>
    room === null || posts === null ? [] : [{ group, room, sequence: posts }],
  )

export const showsRoomLoss = (loss: RoomLoss | null) =>
  loss !== null &&
  (loss.error === 'Changed' || loss.rooms.some(({ posts }) => posts !== null && posts > 0))
