import type { WorkerProfile } from '@harness/contracts/worker-profile'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { providerIcon } from '#components/Icon'

export const identityText = ({ name, settings }: WorkerProfile) =>
  settings ? [name, settings.model, settings.thinking, settings.speed].join(' \u00b7 ') : name

export const workerIdentity = <M>(
  h: Html.H<M>,
  provider: ThreadSummary['provider'],
  profile: WorkerProfile,
) =>
  h.span
    .class('worker-identity')
    .children(providerIcon(h, provider), h.span.children(identityText(profile)))
