import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import type { PageView } from '../pull-request-page-view.ts'
import { changeOf } from '../pull-request-page.ts'
import type { PullRequestPage } from '../pull-request-page.ts'
import { activityAge } from '../thread-summary.ts'
import { authorOf, pullRequestAvatar } from './PullRequestAvatar.ts'

export const avatarOf = <M>(h: Html.H<M>, { detail }: PageView, author: string | null) =>
  pullRequestAvatar(h, detail?.avatars, authorOf(author))

export const timeOf = <M>(h: Html.H<M>, at: number, now: number | null) =>
  now !== null &&
  h.time
    .class('page-time')
    .attr('datetime', new Date(at).toISOString())
    .children(activityAge(at, now))

export const failure = <M>(h: Html.H<M>, page: PullRequestPage, slot: string) => {
  const change = changeOf(page, slot)

  return (
    change?.status === 'Failed' &&
    h.p.key('failure').class('environment-alert').attr('role', 'alert').children(change.detail)
  )
}

type EntryRow<M> = {
  readonly open: boolean
  readonly toggled: M
  readonly lead: View.Input<M>
  readonly title: View.Input<M>
  readonly note?: string | undefined
  readonly aside: View.Input<M>
}

export const entryRow = <M>(
  h: Html.H<M>,
  { open, toggled, lead, title, note, aside }: EntryRow<M>,
) =>
  h.button
    .key('toggle')
    .class('page-entry-row')
    .attrs({ type: 'button', 'aria-expanded': `${open}` })
    .on('click', toggled)
    .children(
      lead,
      h.span
        .class('page-entry-text')
        .children(
          h.span.class('page-entry-title').children(title),
          note !== undefined && h.span.class('page-entry-note truncate').children(note),
        ),
      aside,
      icon(h, 'chevronRight'),
    )

export const entryClass = (open: boolean) => (open ? 'page-entry page-conversation' : 'page-entry')

export type Verb = { readonly text: string; readonly tone?: string }

export const authored = <M>(h: Html.H<M>, author: string | null, verb?: Verb) => [
  h.span.class('page-author').children(authorOf(author)),
  verb !== undefined && h.span.class('page-verb').attr('data-tone', verb.tone).children(verb.text),
]

export const previewed = <M>(h: Html.H<M>, preview: string, fallback: string) =>
  h.span.class('truncate').children(preview || fallback)
