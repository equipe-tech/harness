import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { singleClick } from '../repeated-click.ts'

type Stop<M> = {
  readonly stopping: boolean
  readonly primary: boolean
  readonly stop: (() => M) | undefined
}

export const stopButton = <M>(h: Html.H<M>, stop: Stop<M>) =>
  h.button
    .class(
      buttonClass({ variant: stop.primary ? 'primary' : 'secondary', iconOnly: true }),
      'send stop',
    )
    .attrs({
      type: 'button',
      'aria-label': stop.stopping ? 'Stopping run' : 'Stop run',
      'aria-busy': `${stop.stopping}`,
      ...singleClick,
    })
    .disabled(stop.stopping || stop.stop === undefined)
    .on('click', () => stop.stop?.())
    .children(icon(h, 'stop'))
