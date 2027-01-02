import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { confirmButton, confirmDialog } from '#components/ConfirmDialog'
import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import type { MessageEdit } from '../message-edit.ts'

export type EditControl<M> = {
  readonly busy: boolean
  readonly requested: (request: { readonly thread: ThreadId; readonly inputId: InputId }) => M
}

export const editButton = <M>(h: Html.H<M>, busy: boolean, requested: M) =>
  h.span.class('copy-action').children(
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
      .attrs({ type: 'button', ...namedHint('Edit from here'), disabled: busy ? '' : undefined })
      .on('click', requested)
      .children(icon(h, 'pencil')),
  )

export const editTray = <M>(h: Html.H<M>, sending: boolean, cancelled: M) =>
  h.div
    .key('message-edit')
    .class('message-edit')
    .attrs({ role: 'group', 'aria-label': 'Message edit' })
    .children(
      icon(h, 'pencil'),
      h.span.class('message-edit-label').children('Editing an earlier message'),
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs' }))
        .attr('type', 'button')
        .disabled(sending)
        .on('click', cancelled)
        .children('Cancel'),
    )

export const messageEditDialog = <M>(
  h: Html.H<M>,
  edit: MessageEdit | null,
  actions: { readonly closed: M; readonly confirmed: M },
) =>
  confirmDialog(h, {
    key: 'edit-message',
    open: edit !== null,
    closed: actions.closed,
    title: 'Edit from here?',
    description:
      'Sending the edited message removes this message and everything after it from the chat. Files are not restored: edits and commands that already ran stay in place.',
    error:
      edit?.status === 'Failed' ? 'Could not load the images of this message. Try again.' : null,
    action: confirmButton(h, {
      label: 'Edit message',
      confirmed: actions.confirmed,
      busy: edit?.status === 'Loading',
    }),
  })
