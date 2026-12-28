import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { singleClick } from '../repeated-click.ts'

export const pendingActions = <M>(h: Html.H<M>, retry: M, cancel: M | undefined) => [
  cancel !== undefined &&
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
      .attrs({
        type: 'button',
        'aria-label': 'Cancel pending retry',
        title: 'Cancel pending retry',
        ...singleClick,
      })
      .on('click', cancel)
      .children(icon(h, 'close')),
  h.button
    .class(buttonClass({ variant: 'secondary', size: 'xs' }))
    .attrs({ type: 'button', ...singleClick })
    .on('click', retry)
    .children('Retry pending message'),
]

export const cancellationAction = <M>(h: Html.H<M>, retry: M | undefined) =>
  retry === undefined
    ? undefined
    : h.button
        .class(buttonClass({ variant: 'secondary', size: 'xs' }))
        .attr('type', 'button')
        .on('click', retry)
        .children('Retry saving cancellation')
