import type { PullRequestDetail } from '@harness/contracts/pull-request-detail'
import type { Html } from 'effect/ui/html'

export const authorOf = (author: string | null) => author ?? 'ghost'

export const pullRequestAvatar = <M>(
  h: Html.H<M>,
  avatars: PullRequestDetail['avatars'] = {},
  name: string,
) => {
  const src = Object.hasOwn(avatars, name) ? avatars[name] : undefined

  return h.span
    .class('page-avatar')
    .attr('aria-hidden', 'true')
    .children(
      h.span.children(name.slice(0, 1).toUpperCase()),
      src !== undefined &&
        h.img.key(src).attrs({ loading: 'lazy', src, alt: '', referrerpolicy: 'no-referrer' }),
    )
}
