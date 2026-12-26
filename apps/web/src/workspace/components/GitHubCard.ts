import type { GitHubPreview } from '@harness/contracts/github-links'
import type { Html } from 'effect/ui/html'

import { pushedLabel } from '../../projects/repository-list.ts'
import type { ShownItem } from '../github-item-view.ts'
import { referenceMark } from './GitHubReferenceAnchor.ts'

type Entry = GitHubPreview['entry']

type Diff = ShownItem['diff']

const actions: Record<Entry['action'], string> = {
  Opened: 'opened',
  Commented: 'commented',
  Approved: 'approved',
  RequestedChanges: 'requested changes',
  Reviewed: 'reviewed',
  Committed: 'committed',
}

const separator = <M>(h: Html.H<M>) => h.span.attr('aria-hidden', 'true').children('·')

const cardHeader = <M>(
  h: Html.H<M>,
  { repository, item }: GitHubPreview,
  view: ShownItem['view'],
) =>
  h.div
    .class('github-card-header')
    .children(
      referenceMark(h, view, 'commit'),
      h.span.class('github-card-repository').children(repository),
      h.span.children(item._tag === 'Commit' ? item.sha.slice(0, 7) : `#${item.number}`),
      view !== undefined &&
        h.span
          .class('github-card-state')
          .attr('data-tone', view.status.tone)
          .children(view.status.text),
    )

const avatar = <M>(h: Html.H<M>, author: Entry['author']) =>
  author?.avatarUrl === null || author?.avatarUrl === undefined
    ? h.span.class('github-avatar').attr('aria-hidden', 'true')
    : h.img
        .class('github-avatar')
        .attrs({ src: author.avatarUrl, alt: '', referrerpolicy: 'no-referrer' })

const cardAuthor = <M>(h: Html.H<M>, { entry, checkedAt }: GitHubPreview, diff?: Diff) =>
  h.div
    .class('github-card-author')
    .children(
      avatar(h, entry.author),
      h.span.class('github-card-login').children(entry.author?.login ?? 'ghost'),
      h.span.children(actions[entry.action]),
      separator(h),
      h.time
        .attr('datetime', new Date(entry.at).toISOString())
        .children(pushedLabel(entry.at, checkedAt)),
      diff !== undefined && [
        h.span.class('diff-added').children(`+${diff.additions}`),
        h.span.class('diff-removed').children(`−${diff.deletions}`),
      ],
    )

const cardText = <M>(h: Html.H<M>, { entry }: GitHubPreview) =>
  entry.text !== '' &&
  h.p
    .class(entry.action === 'Opened' || entry.action === 'Committed' ? 'github-card-title' : '')
    .children(entry.text)

const cardContent = <M>(h: Html.H<M>, preview: GitHubPreview, shown: ShownItem | undefined) =>
  preview.entry.action === 'Opened' || preview.entry.action === 'Committed'
    ? [
        cardHeader(h, preview, shown?.view),
        cardText(h, preview),
        cardAuthor(h, preview, shown?.diff),
      ]
    : [cardHeader(h, preview, shown?.view), cardAuthor(h, preview), cardText(h, preview)]

export const gitHubCard = <M>(
  h: Html.H<M>,
  preview: GitHubPreview | undefined,
  shown: ShownItem | undefined,
  failure: string | false,
) =>
  preview === undefined
    ? [h.p.class('github-card-status').children(failure === false ? 'Loading…' : failure)]
    : cardContent(h, preview, shown)
