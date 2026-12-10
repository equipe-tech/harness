import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

export const outbound = { target: '_blank', rel: 'noreferrer' }

export const externalLink = <M, R = never>(
  h: Html.H<M>,
  href: string,
  content: View.Input<M, R>,
  title?: string,
) => {
  const url = URL.parse(href)
  const link = h.a.attrs({ ...outbound, href, title })

  return url?.protocol === 'http:' || url?.protocol === 'https:'
    ? link.class('message-link').children(icon(h, 'globe'), content)
    : link.children(content)
}
