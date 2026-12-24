import type { WorkerProfile } from '@harness/contracts/worker-profile'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { providerIcon } from '#components/Icon'

export const workerIdentity = <M>(
  h: Html.H<M>,
  provider: ThreadSummary['provider'],
  { name, settings }: WorkerProfile,
) => {
  const facts = settings
    ? [name, settings.model, settings.thinking, settings.speed].join(' \u00b7 ')
    : name

  return h.span
    .class('worker-identity')
    .attr('title', facts)
    .children(providerIcon(h, provider), h.span.class('truncate').children(facts))
}
