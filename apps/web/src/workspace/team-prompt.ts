import { TeamAudience } from '@harness/contracts/board-view'
import { GroupThreads } from '@harness/contracts/coordination'
import type { ConfirmedTeam } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { RoomId, RoomSummary } from '@harness/contracts/room'
import { PlaceThreads } from '@harness/contracts/thread-placement'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { channelBoard } from './channel-attention.ts'
import { endedRooms } from './ended-rooms.ts'
import { RoomReason } from './room-failure.ts'
import { hasParent } from './thread-summary.ts'

export const LostRoom = Schema.Struct({
  room: Schema.NullOr(RoomId),
  group: RoomSummary.fields.group,
  name: Schema.String,
  posts: Schema.NullOr(Schema.Natural),
})

export const roomEdits = {
  Group: { request: GroupThreads },
  Place: { request: PlaceThreads },
}

const TeamEdit = Schema.TaggedUnion({
  ...roomEdits,
  Restore: { threads: Schema.NonEmptyArray(ThreadId) },
})

type TeamEdit = typeof TeamEdit.Type

export const TeamPrompt = Schema.Struct({
  edit: TeamEdit,
  target: RoomSummary,
  name: Schema.String,
  lost: Schema.Array(LostRoom),
  audience: Schema.NullOr(TeamAudience),
  sending: Schema.Boolean,
  error: Schema.NullOr(RoomReason),
  working: Schema.Array(ThreadId),
})

export type TeamPrompt = typeof TeamPrompt.Type

export const deletesTeam = (edit: TeamEdit) =>
  edit._tag === 'Group' && edit.request.action === 'ungroup'

const inGroup =
  ({ project, group }: RoomSummary) =>
  (row: ThreadSummary) =>
    row.project === project && row.group?.id === group && !hasParent(row)

export const teamThreads = (threads: Workspace['threads'], target: RoomSummary) =>
  threads.filter(inGroup(target))

export const newcomers = (edit: TeamEdit): ReadonlyArray<ThreadId> => {
  if (edit._tag === 'Restore') {
    return edit.threads
  }

  const { group, expectedMemberships = [] } = edit.request

  if (!group || ('action' in edit.request && edit.request.action !== 'add')) {
    return []
  }

  return expectedMemberships.filter((member) => member.group !== group).map(({ thread }) => thread)
}

const targetOf = (threads: Workspace['threads'], edit: TeamEdit): RoomSummary | undefined => {
  if (edit._tag === 'Restore') {
    const row = threads.find(({ id }) => id === edit.threads[0])

    return row?.group && { project: row.project, group: row.group.id }
  }

  const { project, group } = edit.request

  return group && (deletesTeam(edit) || newcomers(edit).length > 0) ? { project, group } : undefined
}

export const teamPrompt = (workspace: Workspace, edit: TeamEdit): TeamPrompt | undefined => {
  const target = targetOf(workspace.threads, edit)
  const group = target && workspace.threads.find(inGroup(target))?.group

  return (
    group && {
      edit,
      target,
      name: group.name,
      lost: edit._tag === 'Restore' || deletesTeam(edit) ? [] : endedRooms(workspace, edit.request),
      audience: null,
      sending: false,
      error: null,
      working: [],
    }
  )
}

export const lastOfTeam = (workspace: Workspace, edit: Exclude<TeamEdit, { _tag: 'Restore' }>) =>
  !deletesTeam(edit) &&
  endedRooms(workspace, edit.request).some(
    ({ group }) =>
      channelBoard(workspace.rooms, { project: edit.request.project, group }) !== undefined,
  )

export const archivedInTeam = ({ rooms, threads }: Workspace, id: ThreadId) => {
  const row = threads.find((thread) => thread.id === id)

  if (!row?.group || row.archivedAt === undefined) {
    return false
  }

  const target = { project: row.project, group: row.group.id }

  return (
    channelBoard(rooms, target) !== undefined ||
    teamThreads(threads, target).every(({ archivedAt }) => archivedAt !== undefined)
  )
}

export const knownTeam = ({ rooms }: Workspace, { target }: TeamPrompt) =>
  channelBoard(rooms, target) !== undefined

export const refreshedEdit = (
  threads: Workspace['threads'],
  { edit, target }: TeamPrompt,
): TeamEdit => {
  if (edit._tag !== 'Group' || !deletesTeam(edit)) {
    return edit
  }

  const members = teamThreads(threads, target)
  const name = members[0]?.group?.name

  return {
    ...edit,
    request: {
      ...edit.request,
      threads: members.map(({ id }) => id),
      ...(name !== undefined && { name }),
    },
  }
}

export const confirmation = (edit: TeamEdit, audience: TeamAudience): ConfirmedTeam => ({
  room: audience.room,
  readers: audience.readers.map(({ thread }) => thread),
  ...(deletesTeam(edit) && audience.reports > 0 && { losesReports: audience.reports }),
})
