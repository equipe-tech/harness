import type { GitHubActor } from '@harness/contracts/github-links'
import type { Html } from 'effect/ui/html'

export const ghost: typeof GitHubActor.Type = { login: 'ghost', avatarUrl: null }

export const actorAvatar = <M>(h: Html.H<M>, { login, avatarUrl }: typeof GitHubActor.Type) =>
  h.span
    .class('actor-avatar')
    .attr('aria-hidden', 'true')
    .children(
      h.span.children(login.slice(0, 1).toUpperCase()),
      avatarUrl !== null &&
        h.img.key(avatarUrl).attrs({ src: avatarUrl, alt: '', referrerpolicy: 'no-referrer' }),
    )
