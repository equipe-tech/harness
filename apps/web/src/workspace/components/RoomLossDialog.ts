import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'

import { buttonClass } from '#components/Button'
import { dialogFrame } from '#components/DialogFrame'
import type { DialogParts } from '#components/DialogFrame'

import type { RoomPart } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { counted } from '../count-label.ts'
import { showsRoomLoss } from '../ended-rooms.ts'
import type { RoomLoss } from '../room-panel.ts'

export const FocusRoomReview = Mount.make('FocusRoomReview', {}, (element: HTMLElement) =>
  Effect.sync(() => {
    element.focus({ preventScroll: true })

    return Component.noop
  }),
)

const move = (edit: RoomLoss['edit']) => {
  if (edit._tag === 'Place') {
    return edit.request.group === null ? 'Remove' : 'Move'
  }

  switch (edit.request.action) {
    case 'ungroup':
      return 'Ungroup'
    case 'create':
      return 'Create group'
    case 'remove':
      return 'Remove'
    default:
      return 'Move'
  }
}

const consequence = (h: H, { edit, rooms }: RoomLoss) => {
  const [first] = rooms

  if (!first || first.posts === null) {
    return 'Checking the room…'
  }

  const kept =
    edit._tag === 'Group' && edit.request.action === 'ungroup'
      ? `All ${edit.request.threads?.length} threads, including archived ones, keep their conversations.`
      : 'The threads keep their conversations.'

  const posts = first.posts === 1 ? 'its only post' : `all ${first.posts} posts`

  const note = `${kept} This can’t be undone.`

  if (rooms.length === 1) {
    return `No thread stays in "${first.name}", so its room and ${posts} are deleted. ${note}`
  }

  return [
    'No thread stays in these groups, so their rooms are deleted.',
    ...rooms.map(({ group, name, posts }) =>
      h.span.key(group).children(h.br, `"${name}", ${counted(posts ?? 0, 'post')}.`),
    ),
    h.br,
    note,
  ]
}

const content = (h: H, dialog: DialogParts, loss: RoomLoss, sequence: number) => {
  const { edit, rooms, sending } = loss
  const cancel = h.button.class(buttonClass({ variant: 'ghost' }))
  const initial = loss.error === 'Changed' && !sending ? cancel.onMount(FocusRoomReview()) : cancel
  const amount = rooms.length
  const title = amount === 1 ? `Delete the room of "${rooms[0]?.name}"?` : `Delete ${amount} rooms?`
  const action = `${move(edit)} and delete ${amount === 1 ? 'room' : counted(amount, 'room')}`

  return [
    h.div.class('dialog-header').children(dialog.title(h.h2.class('dialog-title')).children(title)),
    h.div
      .class('dialog-body')
      .children(
        dialog
          .description(h.p.class('dialog-description'))
          .attr('aria-live', 'polite')
          .children(consequence(h, loss)),
        loss.error === 'Changed' &&
          h.p
            .class('dialog-status')
            .attr('role', 'alert')
            .children('New posts arrived. Check the number, then confirm again.'),
      ),
    h.div.class('dialog-footer').children(
      h.div.class('dialog-status'),
      h.div.class('dialog-actions').children(
        dialog.initialFocus(dialog.close(initial)).disabled(sending).children('Cancel'),
        h.button
          .class(buttonClass({ variant: 'destructive' }))
          .attrs({ type: 'button', 'aria-busy': `${sending}` })
          .disabled(sending || rooms.some(({ posts }) => posts === null))
          .on('click', AppMessage.ConfirmedRoomLoss({ sequence }))
          .children(action),
      ),
    ),
  ]
}

export const roomLossDialog = (
  h: H,
  { rooms: { loss }, groupSequence: sequence }: AppModel,
): RoomPart =>
  dialogFrame(h, {
    key: 'room-loss',
    role: 'alertdialog',
    open: showsRoomLoss(loss),
    closed: loss?.sending ? undefined : AppMessage.ClosedRoomLoss({ sequence }),
    viewportClass: 'checkout-viewport',
    popup: (dialog) => {
      const popup = h.div.class('dialog')
      const target = loss?.sending ? popup.onMount(FocusRoomReview()) : popup

      return dialog.popup(target).children(loss && content(h, dialog, loss, sequence))
    },
  })
