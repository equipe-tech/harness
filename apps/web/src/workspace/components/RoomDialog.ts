import { AsyncResult } from 'effect/reactivity'

import { dialogFrame } from '#components/DialogFrame'

import type { RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { blocksRoom, changeableRoom } from '../room-changes.ts'
import { roomChangeFailureText } from '../room-failure.ts'
import { confirmActions } from './ConfirmActions.ts'

const description = (name: string, total: number) => {
  if (total === 0) {
    return `The room of "${name}" has no posts.`
  }

  const count = total === 1 ? 'the only post' : `all ${total} posts`

  return `This deletes ${count} in "${name}". This can’t be undone.`
}

const turningOff = ({ state, key, queries }: RoomView) => {
  const change = state.rooms.changes[key]
  const current = change?.action._tag === 'TurnOff' ? change : undefined
  const page = AsyncResult.isSuccess(queries.room) ? queries.room.value : undefined
  const sending = blocksRoom(current, page)

  return {
    error: current?.error,
    sending,
    disabled: !changeableRoom(state, queries, key),
  }
}

export const roomDialog = (h: H, view: RoomView) => {
  const { queries, workspace, members, key, reconnecting } = view
  const { room } = queries
  const name = members[0]?.group?.name

  if (!name || !workspace.rooms || workspace.preview || !AsyncResult.isSuccess(room)) {
    return undefined
  }

  const opened = room.value._tag === 'Opened' ? room.value : undefined
  const { error, sending, disabled } = turningOff(view)

  return dialogFrame(h, {
    key: 'turn-off-room',
    open: opened !== undefined && view.state.rooms.turningOff === key,
    closed: AppMessage.ClosedRoomOff(),
    role: 'alertdialog',
    popup: (dialog) =>
      dialog.popup(h.div.class('dialog')).children(
        h.div
          .class('dialog-header')
          .children(dialog.title(h.h2.class('dialog-title')).children('Turn off this room?')),
        h.div.class('dialog-body').children(
          dialog
            .description(h.p.class('dialog-description'))
            .attr('aria-live', 'polite')
            .children(description(name, opened?.total ?? 0)),
        ),
        h.div.class('dialog-footer').children(
          h.div
            .class('dialog-status')
            .children(error && h.p.attr('role', 'alert').children(roomChangeFailureText(error))),
          confirmActions(h, dialog, {
            label: sending ? 'Turning off…' : 'Turn off room',
            confirmed:
              opened &&
              AppMessage.ConfirmedRoomOff({ key, room: opened.room, sequence: opened.total }),
            sending,
            offline: reconnecting,
            disabled,
          }),
        ),
      ),
  })
}
