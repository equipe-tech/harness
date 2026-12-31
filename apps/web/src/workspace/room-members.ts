import { roomWaitName } from '@harness/contracts/room'
import type { RoomSummary } from '@harness/contracts/room'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Function } from 'effect'

import type { AppModel } from '../app-state.ts'
import type { ArchiveChange } from './components/ThreadArchive.ts'
import { counted } from './count-label.ts'
import { hasParent, isArchived, latestFirst, waitText } from './thread-summary.ts'

export const isRoomMember = (
  thread: ThreadSummary,
  { project, group }: RoomSummary,
  change?: ArchiveChange,
) =>
  thread.project === project &&
  thread.group?.id === group &&
  !isArchived(thread, change) &&
  !hasParent(thread)

const membersByThread = Function.memoize((threads: Workspace['threads']) =>
  Function.memoize((archives: AppModel['archives']) =>
    Function.memoize((room: RoomSummary) =>
      threads.filter((thread) => isRoomMember(thread, room, archives[thread.id])),
    ),
  ),
)

export const roomMembers = (
  threads: Workspace['threads'],
  room: RoomSummary,
  archives: AppModel['archives'],
): ReadonlyArray<ThreadSummary> => membersByThread(threads)(archives)(room)

const finished = ({ status, alert, lifecycle }: ThreadSummary) =>
  status === 'Done' ||
  (status === 'Idle' && alert?.kind === 'Done') ||
  lifecycle?.state === 'Completed'

export const listensToRoom = ({ group, status, waitingFor }: ThreadSummary) =>
  status === 'Running' &&
  group !== undefined &&
  waitingFor?.includes(roomWaitName(group.name)) === true

export const roomWaitText = (thread: ThreadSummary) => {
  const { group, waitingFor } = thread

  if (!group || !waitingFor || !listensToRoom(thread)) {
    return waitText(thread)
  }

  const others = waitingFor.filter((name) => name !== roomWaitName(group.name))

  return Arr.isReadonlyArrayNonEmpty(others)
    ? `Listening · ${waitText({ waitingFor: others })}`
    : 'Listening'
}

const memberStatus = (thread: ThreadSummary) => {
  const { status, starting, unseenFailure } = thread

  if (status === 'Waiting' || (status === 'Failed' && unseenFailure !== false)) {
    return 'Needs'
  }

  if (status === 'Running' || starting) {
    return 'Running'
  }

  return finished(thread) ? 'Done' : status
}

const glance = (
  needs: number,
  working: number,
  listening: number,
  done: number,
  failed: number,
  idle: number,
) => {
  if (done > 0 && needs + working + listening + failed + idle === 0) {
    return `All ${done} done`
  }

  return [
    needs > 0 && counted(needs, 'needs you', 'need you'),
    working > 0 && `${working} working`,
    listening > 0 && `${listening} listening`,
    done > 0 && `${done} done`,
    failed > 0 && `${failed} failed`,
    idle > 0 && `${idle} idle`,
  ]
    .filter(Boolean)
    .join(' · ')
}

export const roomMemberRows = Function.memoize((threads: Workspace['threads']) => {
  const groups = Map.groupBy(latestFirst(threads), memberStatus)
  const needs = groups.get('Needs') ?? []

  const waiting = needs.find(
    ({ status, alert }) => status === 'Waiting' && alert?.kind === 'Waiting',
  )

  const first =
    waiting?.alert?.kind === 'Waiting'
      ? { thread: waiting.id, sequence: waiting.alert.sequence }
      : undefined

  const rows = (status: Exclude<ThreadSummary['status'], 'Waiting'>) =>
    (groups.get(status) ?? []).map((thread) => ({ thread, status }))

  const running = rows('Running')

  const listening = running.filter(
    ({ thread }) => thread.waitingFor?.length === 1 && listensToRoom(thread),
  ).length

  const done = rows('Done')
  const failed = rows('Failed')
  const idle = rows('Idle')

  return {
    needs,
    first,
    members: [...running, ...done, ...failed, ...idle],
    glance: glance(
      needs.length,
      running.length - listening,
      listening,
      done.length,
      failed.length,
      idle.length,
    ),
  }
})

export const membersExpanded = (state: AppModel, count: number) =>
  state.rooms.unfolded ?? (!state.overlaidPanel && count <= 6)
