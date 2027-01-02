import type { ThreadId } from '@harness/contracts/ids'
import { AsyncResult } from 'effect/reactivity'

import { icon } from '#components/Icon'
import { threadStatusLabel } from '#components/ThreadStatus'

import type { RoomQueries } from '../../app-room-queries.ts'
import type { RoomPart, RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { channelBoard } from '../channel-attention.ts'
import { foldRows } from '../finished-fold.ts'
import { membersExpanded, roomMemberRows, roomWaitText } from '../room-members.ts'
import { activityAge } from '../thread-summary.ts'
import { isReconnecting } from '../workspace-connection.ts'
import { activityRow, finishedToggle } from './ActivityRow.ts'

export const roomReconnecting = ({ workspace, room }: RoomQueries) =>
  isReconnecting(workspace) || (AsyncResult.isSuccess(room) && room.value.reconnecting === true)

export const roomGlance = (
  h: H,
  { members, queries, workspace, target }: RoomView,
  phrase?: string,
  reconnecting = roomReconnecting(queries),
): RoomPart => {
  const { glance, counts } = roomMemberRows(members)
  const text = channelBoard(workspace.rooms, target) && counts ? `Members: ${counts}` : glance

  return h.p
    .class('room-line')
    .children(
      reconnecting ? `${text} · Reconnecting…` : text,
      phrase && ' · ',
      phrase && h.span.class('room-state').children(phrase),
    )
}

type Member = ReturnType<typeof roomMemberRows>['members'][number]

const memberRow = (
  h: H,
  { thread, status }: Member,
  selected: ThreadId | null,
  now: number | null,
) => {
  const { id, title, lastActivityAt } = thread
  const wait = status === 'Running' ? roomWaitText(thread) : undefined
  const label = wait ?? threadStatusLabel[status]

  const time =
    lastActivityAt === null || now === null
      ? label
      : `${label} · ${activityAge(lastActivityAt, now)}`

  return h.li.key(`member-${id}`).children(
    activityRow(h, {
      status,
      title,
      time,
      current: id === selected,
      label: `${title}, ${time}`,
      hint: `${title} · ${time}`,
      open: AppMessage.PickedThread({ id }),
    })
      .on('focusin', AppMessage.FocusedOverviewRow({ row: id }))
      .on('focusout', AppMessage.FocusedOverviewRow({ row: null })),
  )
}

const listedMembers = (
  h: H,
  members: ReadonlyArray<Member>,
  expanded: boolean,
  focused: string | null,
  selected: ThreadId | null,
  now: number | null,
) => {
  const active = members.filter(({ status }) => status === 'Running')
  const finished = members.filter(({ status }) => status === 'Done')
  const remaining = members.slice(active.length + finished.length)
  const { shown, folded } = foldRows(finished, expanded, ({ thread }) => thread.id === focused)
  const toggle = finishedToggle(h, folded, expanded, AppMessage.ToggledRoomFinished())
  const row = (member: Member) => memberRow(h, member, selected, now)

  return h.ul.children(
    active.map(row),
    shown.map(row),
    toggle && h.li.key('finished').attr('role', 'none').children(toggle),
    remaining.map(row),
  )
}

export const roomMemberList = (h: H, { members, state }: RoomView): RoomPart => {
  const rows = roomMemberRows(members).members
  const only = members.length === 1

  if (!only && rows.length === 0) {
    return undefined
  }

  const expanded = membersExpanded(state, members.length)
  const heading = h.id('room-members')
  const { rooms, workerPanel, selected, sidebarNow } = state

  return h.section
    .class('room-members')
    .attr('aria-labelledby', heading)
    .children(
      h.h3.attr('id', heading).children(
        h.button
          .attrs({ type: 'button', 'aria-expanded': `${expanded}` })
          .on('click', AppMessage.ToggledRoomMembers())
          .children('Members', icon(h, expanded ? 'chevronDown' : 'chevronRight')),
      ),
      expanded &&
        h.lazy(listedMembers, rows, rooms.finished, workerPanel.focusedRow, selected, sidebarNow),
      expanded && only && h.p.class('room-line').children('Only one thread is in this group.'),
    )
}
