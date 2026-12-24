import type { GitHubItemStatus, GitHubPreview } from '@harness/contracts/github-links'
import type { Html } from 'effect/ui/html'

import { pushedLabel } from '../../projects/repository-list.ts'
import { itemView } from '../github-item-view.ts'
import { referenceMark } from './GitHubReferenceAnchor.ts'

type Entry = GitHubPreview['entry']

type Pull = GitHubItemStatus['pull']

const actions: Record<Entry['action'], string> = {
  Opened: 'opened',
  Commented: 'commented',
  Approved: 'approved',
  RequestedChanges: 'requested changes',
  Reviewed: 'reviewed',
  Committed: 'committed',
}

const separator = <M>(h: Html.H<M>) => h.span.attr('aria-hidden', 'true').children('·')

const cardHeader = <M>(h: Html.H<M>, { repository, item }: GitHubPreview, pull: Pull) => {
  const view = itemView(item, pull)

  return h.div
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
}

const avatar = <M>(h: Html.H<M>, author: Entry['author']) =>
  author?.avatarUrl === null || author?.avatarUrl === undefined
    ? h.span.class('github-avatar').attr('aria-hidden', 'true')
    : h.img
        .class('github-avatar')
        .attrs({ src: author.avatarUrl, alt: '', referrerpolicy: 'no-referrer' })

const cardAuthor = <M>(h: Html.H<M>, { entry, checkedAt }: GitHubPreview, pull: Pull) =>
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
      pull !== null && [
        h.span.class('diff-added').children(`+${pull.additions}`),
        h.span.class('diff-removed').children(`−${pull.deletions}`),
      ],
    )

const cardText = <M>(h: Html.H<M>, { entry }: GitHubPreview) =>
  entry.text !== '' &&
  h.p
    .class(entry.action === 'Opened' || entry.action === 'Committed' ? 'github-card-title' : '')
    .children(entry.text)

const cardContent = <M>(h: Html.H<M>, preview: GitHubPreview, pull: Pull) =>
  preview.entry.action === 'Opened' || preview.entry.action === 'Committed'
    ? [cardHeader(h, preview, pull), cardText(h, preview), cardAuthor(h, preview, pull)]
    : [cardHeader(h, preview, pull), cardAuthor(h, preview, null), cardText(h, preview)]

export const gitHubCard = <M>(
  h: Html.H<M>,
  preview: GitHubPreview | undefined,
  pull: Pull | undefined,
  failure: string | false,
) =>
  preview === undefined
    ? [h.p.class('github-card-status').children(failure === false ? 'Loading…' : failure)]
    : cardContent(h, preview, pull ?? null)
