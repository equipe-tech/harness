import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { AlertDialog, Dialog } from 'effect/ui/kit'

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
