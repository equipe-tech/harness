import { groupLook } from '@harness/contracts/coordination'
import { Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Mount } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import { workerActions } from '../../app-activity.ts'
import type { RoomPart, RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { reopenedMessage } from '../room-draft.ts'
import { roomChangeFailureText } from '../room-failure.ts'
import { isArchived } from '../thread-summary.ts'
import { composerFocus } from '../worker-panel.ts'
import { isReconnecting } from '../workspace-connection.ts'
import { choiceMenu } from './ChoiceMenu.ts'
import { CopyButton } from './CopyButton.ts'
import { groupMark } from './GroupMark.ts'
import { panelFrame } from './PanelFrame.ts'
import { roomAnnouncements } from './RoomAnnouncements.ts'
import { roomComposer } from './RoomComposer.ts'
import { roomLog } from './RoomLog.ts'
import { roomGlance, roomMemberList, roomReconnecting } from './RoomMembers.ts'
import { roomQuestions } from './RoomQuestions.ts'

export const RoomHeading = Html.ref('RoomHeading', 'h2')
export const TurnOnRoom = Html.ref('TurnOnRoom', 'button')

const heading = (h: H, { members }: RoomView) => {
  const group = members[0]?.group

  return h.div.class('room-title').children(
    group && groupMark(h, groupLook(group)),
    h.h2
      .ref(RoomHeading)
      .class('truncate')
      .attrs({ title: group?.name, tabindex: '-1', 'data-arrival': '' })
      .children(group?.name ?? 'Room'),
  )
}

const roomMenu = (h: H, { queries, state, workspace, key }: RoomView, name: string) => {
  if (workspace.preview || !AsyncResult.isSuccess(queries.room)) {
    return undefined
  }

  const offline = roomReconnecting(queries)

  return choiceMenu(h, {
    key: 'room-options',
    open: state.rooms.menu === 'Room',
    label: `Room options for ${name}`,
    ...(offline && { title: 'Waiting for the connection' }),
    disabled: offline,
    look: buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }),
    content: icon(h, 'more'),
    choices: [
      {
        value: 'TurnOff',
        label: 'Turn off room…',
        danger: true,
        message: AppMessage.RequestedRoomOff({ key }),
      },
    ],
    changed: (open) => AppMessage.ChangedRoomMenu({ menu: open ? 'Room' : null }),
  })
}

const turnOnRow = (key: string) => `room-turn-on:${key}`

const LeftTurnOn = Mount.makeStream(
  'LeftTurnOn',
  { beforeCommit: true },
  (button: HTMLButtonElement) =>
    Stream.fromEventListener(button, 'blur').pipe(
      Stream.as(AppMessage.FocusedOverviewRow({ row: null })),
    ),
)

const offRoom = (h: H, view: RoomView, name: string) => {
  const { state, key, workspace, queries } = view
  const { change } = state.rooms
  const current = change?.key === key && change.action._tag === 'TurnOn' ? change : null
  const pending = current?.error === null
  const offline = roomReconnecting(queries)

  return h.section.class('room-message').children(
    h.h3.children(`Room for ${name}`),
    h.p.children(
      'Agents in this group can post what they find to each other, and you see every post. Runs use more tokens.',
    ),
    !workspace.preview &&
      h.button
        .ref(TurnOnRoom)
        .class(buttonClass({}), 'room-action')
        .attrs({
          type: 'button',
          'aria-busy': `${pending}`,
          'aria-disabled': `${pending}`,
          ...describedHint(offline ? 'Waiting for the connection' : undefined),
        })
        .disabled(offline)
        .on('focus', AppMessage.FocusedOverviewRow({ row: turnOnRow(key) }))
        .onMount(LeftTurnOn())
        .on('click', AppMessage.RequestedRoomOn({ key }))
        .children(pending ? 'Turning on…' : 'Turn on room'),
    current?.error && h.p.attr('role', 'alert').children(roomChangeFailureText(current.error)),
  )
}

const missingGroup = (h: H, { state, key, workspace, target }: RoomView) => {
  const archived = workspace.threads.some(
    (thread) =>
      thread.project === target.project &&
      thread.group?.id === target.group &&
      isArchived(thread, state.archives[thread.id]),
  )

  const draft = state.rooms.drafts[key]

  const text = draft?.outgoing
    ? reopenedMessage(draft.outgoing.message, draft.message).text
    : draft?.message.text

  return h.div
    .class('room-message')
    .children(
      h.p.children(
        archived
          ? 'Unarchive a thread in this group to open the room.'
          : roomChangeFailureText('NotMember'),
      ),
      text && CopyButton(h, { key, props: { text, caption: 'Copy your draft' } }),
    )
}

const roomHeader = (h: H, view: RoomView, title: RoomPart, name: string | undefined) => {
  const glance = roomGlance(h, view)
  const menu = name && roomMenu(h, view, name)

  return h.header
    .class('room-header')
    .children(h.div.class('room-headline').children(title ?? glance, menu), title && glance)
}

type RoomFocus = ReturnType<typeof AppMessage.FocusedChat> | undefined

const roomContainer = (h: H, { state, key }: RoomView, focused: RoomFocus) => {
  const body = h.div.key(key).class('room')
  const outgoing = state.rooms.drafts[key]?.outgoing

  if (outgoing?.status !== 'Failed' || outgoing.unconfirmed) {
    return body
  }

  return body
    .on('focusin', () => {
      const row = globalThis.document?.activeElement?.getAttribute('data-room-post-action')

      return row ? AppMessage.FocusedOverviewRow({ row }) : focused
    })
    .on('focusout', AppMessage.FocusedOverviewRow({ row: null }))
}

const roomBody = (h: H, view: RoomView, title: RoomPart, focused: RoomFocus): RoomPart => {
  const { members, workspace, queries } = view
  const body = roomContainer(h, view, focused)

  if (!workspace.rooms) {
    return body.children(
      h.p.class('room-message').children(roomChangeFailureText('ServerOutdated')),
    )
  }

  const name = members[0]?.group?.name

  if (!name && !isReconnecting(queries.workspace)) {
    return body.children(missingGroup(h, view))
  }

  const off = AsyncResult.isSuccess(queries.room) && queries.room.value._tag === 'Off'

  if (off) {
    return body.children(
      title && h.header.class('room-header').children(h.div.class('room-headline').children(title)),
      offRoom(h, view, name ?? 'Room'),
    )
  }

  return body.children(
    roomHeader(h, view, title, name),
    h.div.class('room-status').children(roomQuestions(h, view), roomMemberList(h, view)),
    roomLog(h, view),
    roomComposer(h, view, view.state.workerPanel.focusedRow === turnOnRow(view.key)),
  )
}

export const roomPanel = (h: H, view: RoomView, tabs: RoomPart): RoomPart => {
  const { workerPanel: panel } = view.state
  const { owns, claims } = composerFocus(panel, 'Room')
  const focused = owns && !claims ? undefined : AppMessage.FocusedChat({ composer: 'Room' })
  const title = heading(h, view)

  return panelFrame(
    h,
    { panel },
    workerActions,
    'Room',
    tabs ?? title,
    roomBody(h, view, tabs ? title : undefined, focused),
    { focused, header: roomAnnouncements(h, view) },
  )
}
