import type { RoomSummary } from '@harness/contracts/room'
import type { ThreadDetail, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'

import type { AppModel } from '../app-state.ts'
import { channelBoard } from './channel-attention.ts'
import type { ArchiveChange } from './components/ThreadArchive.ts'
import { listed } from './count-label.ts'
import { roomChangeFailureText } from './room-failure.ts'
import { isRoomMember } from './room-members.ts'
import { roomKey } from './room-panel.ts'
import type { TeamStop } from './room-panel.ts'
import { onlyWaits, pausedAtLimit } from './thread-summary.ts'

const works = ({ status, starting }: ThreadSummary) =>
  status === 'Running' || status === 'Waiting' || starting === true

const stoppable = (member: ThreadSummary) => works(member) || pausedAtLimit(member)

export const canStopTeam = (members: ReadonlyArray<ThreadSummary>) => members.some(stoppable)

export const teamWorks = (members: ReadonlyArray<ThreadSummary>) => members.some(works)

export const namedTeam = (titles: ReadonlyArray<string>) =>
  titles.length > 3
    ? `${titles.slice(0, 2).join(', ')} and ${titles.length - 2} others`
    : listed(titles)

export const teamStopNotice = (
  { failure, unconfirmed, complete }: TeamStop,
  members: ReadonlyArray<ThreadSummary>,
) => {
  if (failure) {
    return failure === 'ServerOutdated'
      ? roomChangeFailureText(failure)
      : 'Could not confirm that the team stopped.'
  }

  const active = members.filter((member) => unconfirmed.includes(member.id))

  return (
    [
      active.length > 0 &&
        `Could not confirm that ${namedTeam(active.map(({ title }) => title))} stopped.`,
      !complete && 'Some agents may still start.',
    ]
      .filter(Boolean)
      .join(' ') || undefined
  )
}

export const idleTeam = (
  members: ReadonlyArray<ThreadSummary>,
  stop: TeamStop | undefined,
): boolean =>
  stop?.sending !== true &&
  (!teamWorks(members) || (stop !== undefined && teamStopNotice(stop, members) !== undefined))

const seenStopped = (stopped: TeamStop['stopped'], active: boolean): TeamStop['stopped'] => {
  if (stopped === 'Confirmed' && !active) {
    return 'SeenIdle'
  }

  return stopped === 'SeenIdle' && active ? 'No' : stopped
}

export const settledTeamStop = (
  key: string,
  stop: TeamStop,
  threads: Workspace['threads'],
): TeamStop => {
  const working = threads.filter(stoppable)
  const ids = new Set(working.map(({ id }) => id))
  const unconfirmed = stop.unconfirmed.filter((id) => ids.has(id))

  const active = working.some(
    ({ project, group }) => group && roomKey({ project, group: group.id }) === key,
  )

  const failure = active ? stop.failure : null
  const stopped = seenStopped(stop.stopped, active)

  return unconfirmed.length === stop.unconfirmed.length &&
    failure === stop.failure &&
    stopped === stop.stopped
    ? stop
    : { ...stop, unconfirmed, failure, stopped }
}

export const staleMemberStops = (stops: AppModel['stops'], threads: Workspace['threads']) => {
  const failed = Object.entries(stops).filter(
    ([, { runId, error }]) => runId === null && error !== null,
  )

  return failed.flatMap(([id]) =>
    threads.some((thread) => thread.id === id && stoppable(thread)) ? [] : [id],
  )
}

export const waitingMember = (
  rooms: Workspace['rooms'],
  thread: ThreadDetail,
  change?: ArchiveChange,
) => {
  const { project, group, runId } = thread

  if (!group || runId !== undefined || !onlyWaits(thread)) {
    return undefined
  }

  const target: RoomSummary = { project, group: group.id }
  const board = channelBoard(rooms, target)

  return board && isRoomMember(thread, target, change) ? { ...target, room: board.room } : undefined
}
