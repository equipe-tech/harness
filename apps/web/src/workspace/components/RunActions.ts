import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

type Stop<M> = {
  readonly stopping: boolean
  readonly stop: (() => M) | undefined
}

export const stopButton = <M>(h: Html.H<M>, stop: Stop<M>) =>
  h.button
    .class(buttonClass({ variant: 'secondary', iconOnly: true }), 'send stop')
    .attrs({
      type: 'button',
      title: 'Stop run',
      'aria-label': stop.stopping ? 'Stopping run' : 'Stop run',
      'aria-busy': `${stop.stopping}`,
    })
    .disabled(stop.stopping || stop.stop === undefined)
    .on('click', () => stop.stop?.())
    .children(icon(h, 'stop'))

export const continueButton = <M>(
  h: Html.H<M>,
  send: { readonly sending: boolean; readonly disabled: boolean },
) =>
  h.button
    .class(buttonClass({ iconOnly: true }), 'send continue')
    .attrs({
      type: 'submit',
      'aria-label': send.sending ? 'Continuing run' : 'Continue run',
      'aria-busy': `${send.sending}`,
    })
    .disabled(send.disabled)
    .children(icon(h, 'play'))
