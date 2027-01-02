import type { Html } from 'effect/ui/html'
import { ToasterRelay, ToastProvider } from 'effect/ui/kit'

import { buttonClass } from './Button.ts'
import { icon } from './Icon.ts'
import { threadStatus } from './ThreadStatus.ts'

const notification = <M>(h: Html.H<M>, type: string | undefined) => {
  switch (type) {
    case 'success':
      return { mark: threadStatus(h, 'Done'), action: 'View result' }
    case 'warning':
      return { mark: threadStatus(h, 'Waiting'), action: 'View questions' }
    case 'error':
      return { mark: threadStatus(h, 'Failed'), action: 'Open thread' }
    case 'info':
      return { mark: icon(h, 'bolt'), action: 'View usage' }
    case 'started':
      return { mark: icon(h, 'check'), action: undefined }
    case 'unsent':
      return { mark: icon(h, 'alert'), action: 'Open draft' }
    case 'update':
      return { mark: icon(h, 'importFile'), action: 'Restart' }
    case 'update-warning':
      return { mark: icon(h, 'alert'), action: 'View update' }
    default:
      return { mark: icon(h, 'alert'), action: undefined }
  }
}

export const notificationToasts = <M>(
  h: Html.H<M>,
  open: (id: string) => M,
  dismiss?: (id: string) => M,
) =>
  ToastProvider(h, {
    ...(dismiss && { onEmit: { Dismissed: ({ id }: { readonly id: string }) => dismiss(id) } }),
    props: { timeout: 8000, swipeDirections: ['left', 'right'] },
    view: (provider) =>
      provider.viewport(h.div.class('notification-toasts')).children(
        ToasterRelay(h, {}),
        provider.toasts.map((toast) => {
          const { mark, action } = notification(h, toast.type)

          return provider.root({ element: h.div.class('notification-toast'), toast }).children(
            provider.content({ element: h.div.class('notification-content'), toast }).children(
              mark,
              provider.title({ element: h.strong, toast }).children(toast.title),
              toast.description !== undefined &&
                provider.description({ element: h.p, toast }).children(toast.description),
              action !== undefined &&
                provider
                  .action({ element: h.button.class(buttonClass({ variant: 'secondary' })), toast })
                  .on('click', open(toast.id))
                  .children(action),
              provider
                .close({
                  element: h.button.class(buttonClass({ variant: 'ghost', iconOnly: true })),
                  toast,
                })
                .attr('aria-label', 'Dismiss notification')
                .children(icon(h, 'close')),
            ),
          )
        }),
      ),
  })
