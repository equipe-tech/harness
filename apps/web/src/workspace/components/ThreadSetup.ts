import type { StartupProgress } from '@harness/contracts/thread-startup'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { StartupSteps } from './StartupSteps.ts'

type Failure<M, R> = {
  readonly reason: View.Content<M, R>
  readonly actions?: { readonly retry: M; readonly remove: M | false } | undefined
}

const failureActions = <M>(h: Html.H<M>, { retry, remove }: { retry: M; remove: M | false }) =>
  h.div.class('startup-actions').children(
    h.button
      .class(buttonClass({ variant: 'secondary', size: 'xs' }))
      .attr('type', 'button')
      .on('click', retry)
      .children(icon(h, 'retry'), 'Retry'),
    remove !== false &&
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs' }))
        .attr('type', 'button')
        .on('click', remove)
        .children(icon(h, 'trash'), 'Delete thread'),
  )

export const threadSetup = <M, R = never>(
  h: Html.H<M>,
  checkout: Checkout,
  progress: StartupProgress | undefined,
  failure?: Failure<M, R>,
) =>
  h.div
    .key('setup')
    .class('thread-setup')
    .children(
      StartupSteps(h, {
        key: 'steps',
        props: { checkout, progress: progress ?? null, failed: failure !== undefined },
      }),
      failure !== undefined &&
        h.div
          .class('startup-failure')
          .children(failure.reason, failure.actions && failureActions(h, failure.actions)),
    )
