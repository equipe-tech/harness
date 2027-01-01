import { RoomPostId, roomLimits } from '@harness/contracts/room'
import { Effect } from 'effect'
import { Mount } from 'effect/ui'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import type { RoomPart, RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { lengthNotice } from '../attachment-draft.ts'
import { isDisconnected } from '../environments.ts'
import { withLengthNotice } from '../message-draft.ts'
import { blankRoomDraft, roomAccess, roomDraftCheck } from '../room-draft.ts'
import { roomChangeFailureText } from '../room-failure.ts'
import { roomDrawer } from '../room-mentions.ts'
import type { RoomDraft } from '../room-panel.ts'
import { composerFocus } from '../worker-panel.ts'
import { chipEditor } from './ChipEditor.ts'
import { composerFrame } from './Composer.ts'
import { composerDrawer, fieldDrawer, shownRow } from './ComposerDrawer.ts'

const placeholder = 'Post to the room'
const freshId = () => RoomPostId.make(crypto.randomUUID())

const description = (outgoing: RoomDraft['outgoing'], reconnecting: boolean) => {
  if (reconnecting) {
    return 'Waiting for the connection'
  }

  if (!outgoing || outgoing.reason?.reason === 'Changed') {
    return undefined
  }

  if (outgoing.status !== 'Failed') {
    return 'Sending the last post'
  }

  return outgoing.unconfirmed ? 'Retry the last post first' : 'Retry or discard the last post first'
}

const sendButton = (h: H, disabled: boolean, reason: string | undefined) =>
  h.div.class('composer-actions').children(
    h.button
      .class(buttonClass({ iconOnly: true }), 'send')
      .attrs({ type: 'submit', 'aria-label': placeholder, ...describedHint(reason) })
      .disabled(disabled)
      .on('mousedown', () => AppMessage.FocusedChat({ composer: 'Room' }), { preventDefault: true })
      .children(icon(h, 'send')),
  )

const openSettings = (h: H) =>
  h.button
    .class(buttonClass({ variant: 'link', size: 'xs' }))
    .attr('type', 'button')
    .on('click', AppMessage.PickedSetting({ area: 'Threads', target: 'thread-collaboration' }))
    .children('Open settings')

const reachLine = (h: H, { count, reach }: ReturnType<typeof roomDraftCheck>) =>
  h.div
    .class('room-reach')
    .children(
      h.span.id(h.id('room-recipients')).class('truncate').attr('title', reach).children(reach),
      count >= 1800 &&
        h.span
          .class(count > roomLimits.characters && 'room-over-limit')
          .children(`${count.toLocaleString('en-US')} of 2,000`),
    )

const ConsumedTurnOn = Mount.make('ConsumedTurnOn', {}, () =>
  Effect.succeed(AppMessage.FocusedOverviewRow({ row: null })),
)

const composerContainer = (h: H, key: string, replaceTurnOn: boolean | undefined) => {
  const compose = h.div.key(key).class('room-compose')

  return replaceTurnOn ? compose.onMount(ConsumedTurnOn()) : compose
}

const connectedAccess = ({ state, queries }: RoomView) => {
  const access = roomAccess(queries)

  return isDisconnected(state) ? { ...access, reconnecting: true, live: undefined } : access
}

export const roomComposer = (
  h: H,
  view: RoomView,
  replaceTurnOn?: boolean,
  pause?: RoomPart,
): RoomPart => {
  const { key, state, members } = view
  const { visible, readOnly, reconnecting, live } = connectedAccess(view)

  if (!visible) {
    return undefined
  }

  const draft = state.rooms.drafts[key] ?? blankRoomDraft
  const drawer = readOnly ? undefined : roomDrawer(key, draft, members)
  const check = roomDraftCheck(draft.message, members)

  const warning = draft.cut
    ? [check.alert, lengthNotice].filter(Boolean).join(' ')
    : withLengthNotice(check.alert, draft.message)

  const notice = readOnly ? roomChangeFailureText('CollaborationOff') : warning
  const reason = description(draft.outgoing, reconnecting)
  const disabled = !live || !check.valid || draft.outgoing !== null

  const field = editor(h, view, draft, readOnly, drawer, replaceTurnOn === true)

  return composerContainer(h, key, replaceTurnOn).children(
    pause,
    composerFrame(h, {
      label: 'Room post',
      live: true,
      disabled: readOnly,
      notice,
      noticeAction: readOnly ? openSettings(h) : undefined,
      drawer: undefined,
      above: drawer && h.div.class('menu room-picker').children(composerDrawer(h, drawer)),
      submit: () => AppMessage.SubmittedRoomPost({ key, post: freshId() }),
      raised: [h.div.class('composer-row').children(field, sendButton(h, disabled, reason))],
      context: undefined,
    }).key('composer'),
    reachLine(h, check),
  )
}

const editor = (
  h: H,
  { key, target, members, state }: RoomView,
  draft: RoomDraft,
  readOnly: boolean,
  drawer: ReturnType<typeof roomDrawer>,
  replaceTurnOn: boolean,
) => {
  const base = draft.outgoing?.request.post ?? null
  const focus = composerFocus(state.workerPanel, 'Room')

  return chipEditor(h, {
    label: 'Room post',
    message: draft.message,
    placeholder,
    readOnly,
    edit: (message, caret, rejected) =>
      AppMessage.EditedRoomDraft({ key, base, message, caret, rejected }),
    moved: (caret) => AppMessage.MovedRoomCaret({ key, base, caret }),
    entered: () => AppMessage.EnteredRoomDraft({ key, post: freshId(), shown: shownRow(drawer) }),
    images: undefined,
    drawer: fieldDrawer(h, drawer),
    mentionScope: {
      project: target.project,
      threads: members.filter((member) => !member.starting),
      from: null,
    },
    historyScope: base ?? key,
    autofocusKey: key,
    openOnlyIfFree: true,
    focus: { ...focus, claims: focus.claims || (focus.owns && replaceTurnOn && !readOnly) },
  }).attr('aria-describedby', h.id('room-recipients'))
}
