import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from './Button.ts'
import { dialogFrame } from './DialogFrame.ts'

type ConfirmDialog<M, R> = {
  readonly key: string
  readonly open: boolean
  readonly closed: M | undefined
  readonly title: string
  readonly description: string
  readonly details?: View.Children<M, R> | undefined
  readonly status?: string | undefined
  readonly error?: string | null | undefined
  readonly cancel?: { readonly label?: string; readonly disabled?: boolean }
  readonly action?: View.Input<M, R>
}

type ConfirmButton<M> = {
  readonly label: string
  readonly confirmed: M
  readonly destructive?: boolean
  readonly disabled?: boolean
  readonly busy?: boolean
}

export const confirmButton = <M>(
  h: Html.H<M>,
  { label, confirmed, destructive = false, disabled = false, busy = false }: ConfirmButton<M>,
) =>
  h.button
    .key('confirm')
    .class(buttonClass({ variant: destructive ? 'destructive' : 'primary' }))
    .attrs({ type: 'button', 'aria-busy': `${busy}` })
    .disabled(disabled || busy)
    .on('click', confirmed)
    .children(label)

export const confirmDialog = <M, R = never>(h: Html.H<M>, frame: ConfirmDialog<M, R>) =>
  dialogFrame<M, R>(h, {
    key: frame.key,
    role: 'alertdialog',
    open: frame.open,
    closed: frame.closed,
    viewportClass: 'confirm-viewport',
    popup: (dialog) =>
      dialog.popup(h.div.class('dialog')).children(
        h.div
          .class('dialog-header')
          .children(
            dialog.title(h.h2.class('dialog-title')).children(frame.title),
            dialog.description(h.p.class('dialog-description')).children(frame.description),
          ),
        frame.details && h.div.class('dialog-body').children(...frame.details),
        h.div.class('dialog-footer').children(
          frame.error && h.p.class('dialog-status').attr('role', 'alert').children(frame.error),
          frame.status && h.p.class('dialog-note').attr('role', 'status').children(frame.status),
          h.div.class('dialog-actions').children(
            dialog
              .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
              .disabled(frame.cancel?.disabled === true)
              .children(frame.cancel?.label ?? 'Cancel'),
            frame.action,
          ),
        ),
      ),
  })
