import type { GitHubTarget } from '@harness/contracts/github-links'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { gitHubMark, icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import type { itemView } from '../github-item-view.ts'
import { outbound } from './ExternalLink.ts'

type Reference = {
  readonly url: string
  readonly target?: GitHubTarget
  readonly title: string | undefined
  readonly view: ReturnType<typeof itemView>
  readonly chip: boolean
  readonly searched?: string | undefined
}

export const referenceMark = <M>(
  h: Html.H<M>,
  view: ReturnType<typeof itemView>,
  unknown: IconName | undefined,
) => {
  const name = view?.icon ?? unknown

  return h.span
    .class('reference-mark')
    .attr('data-tone', view?.tone)
    .children(name === undefined ? gitHubMark(h) : icon(h, name))
}

const referenceDot = <M>(h: Html.H<M>, view: ReturnType<typeof itemView>) =>
  view?.status.alerts === true &&
  h.span
    .class('page-dot reference-dot')
    .attrs({ 'data-tone': view.status.tone, 'aria-hidden': 'true' })

const unknownIcon = (url: string, target: GitHubTarget | undefined): IconName | undefined => {
  if (target?._tag === 'Commit') {
    return 'commit'
  }

  return target !== undefined && url.includes('/pull/') ? 'pullRequest' : undefined
}

const description = ({ view }: Reference) =>
  view?.stale === true ? `${view.status.text}, last known state` : view?.status.text

export const referenceAnchor = <M>(
  h: Html.H<M>,
  reference: Reference,
  label: View.Input<M, never>,
) => {
  const { url, target, title, view, chip, searched } = reference
  const boxed = chip && target !== undefined

  return h.a
    .class(`message-link ${boxed ? 'reference-chip' : 'reference-text'}`)
    .attrs({ ...outbound, href: url, title, 'aria-description': description(reference) })
    .children(
      referenceMark(h, view, unknownIcon(url, target)),
      h.span.class('reference-label').attr('data-thread-find-atom', searched).children(label),
      boxed && referenceDot(h, view),
    )
}
