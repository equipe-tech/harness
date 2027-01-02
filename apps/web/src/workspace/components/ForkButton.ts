import type { ThreadId } from '@harness/contracts/ids'
import type { ForkedResponse } from '@harness/contracts/thread-fork'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

export type ForkControl<M> = {
  readonly from: ThreadId
  readonly busy: boolean
  readonly requested: (request: {
    readonly thread: ThreadId
    readonly response: ForkedResponse
  }) => M
}

export const forkButton = <M>(h: Html.H<M>, busy: boolean, requested: M) =>
  h.span.class('copy-action').children(
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
      .attrs({
        type: 'button',
        ...namedHint('Fork from this response'),
        disabled: busy ? '' : undefined,
      })
      .on('click', requested)
      .children(icon(h, 'fork')),
  )
