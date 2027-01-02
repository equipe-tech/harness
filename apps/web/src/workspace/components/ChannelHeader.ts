import type { BoardAttention } from '@harness/contracts/board-view'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { buttonClass } from '#components/Button'
import { ReturnFocus } from '#components/ReturnFocus'
import { threadStatus } from '#components/ThreadStatus'

import type { RoomPart, RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { channelBoard } from '../channel-attention.ts'
import { counted } from '../count-label.ts'
import { teamStopNotice, teamWorks } from '../team-stop.ts'
import { roomGlance } from './RoomMembers.ts'
import { TeamLimit } from './TeamLimit.ts'

const openMember = (h: H, { id, title }: ThreadSummary) =>
  h.button
    .class(buttonClass({ variant: 'secondary', size: 'xs' }))
    .attrs({ type: 'button', title })
    .on('click', AppMessage.PickedThread({ id }))
    .children(h.span.class('truncate').children(`Open ${title}`))

const reasonText = (reason: BoardAttention['reason'], owner: ThreadSummary | undefined) => {
  if (reason === 'Reviewer') {
    return 'The result has no reviewer. Ask a member to review it.'
  }

  return owner
    ? `${owner.title} stopped before it finished a task.`
    : 'A task stopped and its owner left. Ask a member to take over.'
}

const channelAttention = (h: H, { workspace, target, members, state }: RoomView) => {
  const shown = (channelBoard(workspace.rooms, target)?.attention ?? []).filter(
    ({ reason }) => reason === 'Reviewer' || state.workerPanel.view === 'Room',
  )

  const reasons = new Map(
    shown.map(({ reason, thread }) => {
      const owner = members.find(({ id }) => id === thread)

      return [`${reason}:${owner?.id ?? ''}`, { reason, owner }]
    }),
  )

  return (
    reasons.size > 0 &&
    h.ul
      .key('attention')
      .class('channel-attention')
      .attr('aria-label', 'Needs your attention')
      .children(
        Array.from(reasons, ([key, { reason, owner }]) =>
          h.li
            .key(key)
            .children(
              threadStatus(h, 'Waiting'),
              h.p.children(reasonText(reason, owner)),
              owner && openMember(h, owner),
            ),
        ),
      )
  )
}

const heldStop = ({ workspace, target, state, key, members }: RoomView) => {
  const { room, limit } = channelBoard(workspace.rooms, target) ?? {}
  const held = state.rooms.teamStops[key]
  const stop = held?.room === room ? held : undefined
  const sending = stop?.sending === true

  const active = teamWorks(members) || (limit !== undefined && limit.paused.length > 0)

  return { room, stop, sending, active, notice: stop && !sending && teamStopNotice(stop, members) }
}

const stopTeam = (h: H, { key, reconnecting }: RoomView, label: string, busy: boolean) =>
  h.button
    .key(label)
    .class(buttonClass({ variant: 'secondary', size: 'xs' }), 'room-action')
    .attrs({
      type: 'button',
      'aria-busy': `${busy}`,
      'aria-disabled': `${busy || reconnecting}`,
    })
    .onMount(ReturnFocus({ container: '.room-header', target: 'h2' }))
    .on('click', () => (reconnecting ? undefined : AppMessage.RequestedTeamStop({ key })))

const teamStopButton = (h: H, view: RoomView): RoomPart => {
  const { room, sending, active, notice } = heldStop(view)

  return (
    room !== undefined &&
    !notice &&
    (sending || active) &&
    stopTeam(h, view, 'Stop team', sending).children(sending ? 'Stopping…' : 'Stop team')
  )
}

const teamStopStatus = (h: H, view: RoomView): RoomPart => {
  const { room, stop, sending, notice } = heldStop(view)
  const settled = sending ? 'Stopping the team' : stop && stop.stopped !== 'No' && 'Team stopped'

  return (
    room !== undefined &&
    h.div
      .key('team-stop')
      .class('team-stop', !notice && 'visually-hidden')
      .children(
        h.p.attr('role', 'status').children(notice || settled),
        notice && stopTeam(h, view, 'Try again', false).children('Try again'),
      )
  )
}

const runningCommands = (h: H, { members, queries }: RoomView): RoomPart => {
  const result = queries.runningCommands

  const found = AsyncResult.isSuccess(result)
    ? members.flatMap((member) => {
        const running = result.value.find(({ thread }) => thread === member.id)?.running

        return running ? [{ member, running }] : []
      })
    : []

  const total = found.reduce((sum, { running }) => sum + running, 0)

  return (
    total > 0 &&
    h.div
      .key('running-commands')
      .class('running-commands')
      .children(
        h.p
          .attr('role', 'status')
          .children(
            `${counted(total, 'background command is', 'background commands are')} still running.`,
          ),
        ...found.map(({ member: { id, title }, running }) =>
          h.button
            .key(id)
            .class(buttonClass({ variant: 'secondary', size: 'xs' }))
            .attrs({ type: 'button', title, 'aria-label': `Open the commands of ${title}` })
            .on('click', AppMessage.OpenedMemberCommands({ id }))
            .children(
              h.span.class('truncate').children(title),
              found.length > 1 && h.span.children(String(running)),
            ),
        ),
      )
  )
}

const teamLimit = (h: H, { workspace, target, members, state, reconnecting, key }: RoomView) => {
  const limit = channelBoard(workspace.rooms, target)?.limit

  return (
    limit &&
    TeamLimit(h, {
      key: `team-limit-${key}`,
      props: {
        limit,
        members: members.map(({ id, provider }) => ({ id, provider })),
        now: state.sidebarNow,
        blocked: reconnecting || workspace.preview,
      },
    })
  )
}

type HeaderParts = {
  readonly title: RoomPart
  readonly phrase?: string | undefined
  readonly menu?: RoomPart
  readonly alert?: RoomPart
}

export const channelHeader = (
  h: H,
  view: RoomView,
  { title, phrase, menu, alert }: HeaderParts,
) => {
  const glance = roomGlance(h, view, phrase)

  return h.header
    .class('room-header')
    .children(
      h.div.class('room-headline').children(title ?? glance, teamStopButton(h, view), menu),
      title && glance,
      teamStopStatus(h, view),
      runningCommands(h, view),
      channelAttention(h, view),
      teamLimit(h, view),
      alert,
    )
}
