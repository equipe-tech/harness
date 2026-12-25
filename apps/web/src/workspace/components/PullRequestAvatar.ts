import type { PullRequestDetail } from '@harness/contracts/pull-request-detail'
import type { Html } from 'effect/ui/html'

export const authorOf = (author: string | null) => author ?? 'ghost'

export const pullRequestAvatar = <M>(
  h: Html.H<M>,
  avatars: PullRequestDetail['avatars'] = {},
  name: string,
) => {
  const src = Object.hasOwn(avatars, name) ? avatars[name] : undefined

  return src === undefined
    ? h.span
        .class('page-avatar')
        .attr('aria-hidden', 'true')
        .children(name.slice(0, 1).toUpperCase())
    : h.img.class('page-avatar').attrs({ src, alt: '', referrerpolicy: 'no-referrer' })
}
