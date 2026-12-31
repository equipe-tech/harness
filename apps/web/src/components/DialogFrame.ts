import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { AlertDialog, Dialog } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'

export type DialogParts = Parameters<NonNullable<Parameters<typeof Dialog>[1]['view']>>[0]

type DialogFrame<M, R> = {
  readonly key: string
  readonly open: boolean
  readonly closed: M | undefined
  readonly role?: 'dialog' | 'alertdialog'
  readonly pinned?: boolean
  readonly viewportClass?: string | undefined
  readonly popup: (dialog: DialogParts) => View.Input<M, R>
}

type ConfirmFooter<M> = {
  readonly status?: View.Input<M>
  readonly sending?: boolean
  readonly disabled?: boolean
  readonly label: string
  readonly confirmed: M
}

export const confirmFooter = <M>(
  h: Html.H<M>,
  dialog: DialogParts,
  { status, sending = false, disabled = false, label, confirmed }: ConfirmFooter<M>,
) =>
  h.div.class('dialog-footer').children(
    h.div.class('dialog-status').children(status),
    h.div.class('dialog-actions').children(
      dialog
        .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
        .disabled(sending)
        .children('Cancel'),
      h.button
        .class(buttonClass({ variant: 'destructive' }))
        .attrs({ type: 'button', 'aria-busy': `${sending}` })
        .disabled(disabled || sending)
        .on('click', confirmed)
        .children(label),
    ),
  )

export const dialogFrame = <M, R = never>(
  h: Html.H<M>,
  { key, open, closed, role = 'dialog', pinned = false, viewportClass, popup }: DialogFrame<M, R>,
) => {
  const shared = {
    key,
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => closed,
      Settled: () => undefined,
    },
    view: (dialog: DialogParts) =>
      h.div
        .class('dialog-host')
        .children(
          dialog
            .portal(h.div)
            ?.children(
              dialog.backdrop(h.div.class('dialog-backdrop')),
              dialog
                .viewport(h.div.class('dialog-viewport', viewportClass))
                .children(popup(dialog)),
            ),
        ),
  }

  return role === 'alertdialog'
    ? AlertDialog(h, { ...shared, props: { open } })
    : Dialog(h, { ...shared, props: { open, disablePointerDismissal: pinned } })
}
