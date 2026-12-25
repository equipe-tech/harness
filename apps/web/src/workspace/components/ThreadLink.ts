import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { threadHref } from '../thread-reference-links.ts'

export type ThreadLinks<M> = (id: ThreadId) =>
  | {
      readonly title: string
      readonly status: ThreadSummary['status']
      readonly archived: boolean
      readonly picked?: M
    }
  | undefined

export const threadAnchor = <M>(h: Html.H<M>, id: ThreadId, picked: M) =>
  h.a
    .attr('href', threadHref(id))
    .on(
      'click',
      ({ button, ctrl, meta, shift, alt }) =>
        button === 0 && !ctrl && !meta && !shift && !alt ? picked : undefined,
      { preventDefault: true },
    )

export const threadChip = <M, R = never>(
  h: Html.H<M>,
  id: ThreadId,
  links: ThreadLinks<M> | undefined,
  content: View.Input<M, R>,
) => {
  const target = links?.(id)

  if (target?.picked === undefined) {
    return h.span.attr('title', target?.title).children(content)
  }

  return threadAnchor(h, id, target.picked)
    .class('reference-chip thread-chip')
    .attr('title', `${target.title} · ${threadStatusLabel[target.status]}`)
    .children(threadStatus(h, target.status), h.span.class('truncate').children(content))
}
