import type { GitHubPreview, GitHubRemote } from '@harness/contracts/github-links'
import { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { PreviewCard } from 'effect/ui/kit'

import { gitHubMark, icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { pushedLabel } from '../../projects/repository-list.ts'
import { GetGitHubPreview } from '../../queries/GetGitHubPreview.ts'
import { GetThreadGitHubRemote } from '../../queries/GetThreadGitHubRemote.ts'
import { GitHubReference, gitHubUrlTarget, needsRemote, referenceLink } from '../github-links.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { outbound } from './ExternalLink.ts'

const GitHubLinkSource = Schema.TaggedUnion({
  Url: { url: Schema.String },
  Reference: { reference: GitHubReference },
})

type GitHubLinkSource = typeof GitHubLinkSource.Type

const GitHubLinkMessage = UiSchema.TaggedEnum({ RequestedOpenCard: {}, RequestedCloseCard: {} })

type H = Html.H<typeof GitHubLinkMessage.Type>

type Item = GitHubPreview['item']

type Entry = GitHubPreview['entry']

type RemoteEntries = ReadonlyArray<{
  readonly result: AsyncResult.AsyncResult<GitHubRemote | null, WorkspaceError>
}>

const resolvedLink = (source: GitHubLinkSource, remote: RemoteEntries) => {
  if (source._tag === 'Url') {
    const target = gitHubUrlTarget(source.url)

    return target === undefined ? { url: source.url } : { url: source.url, target }
  }

  if (!needsRemote(source.reference)) {
    return referenceLink(source.reference, null)
  }

  const result = remote[0]?.result

  return result !== undefined && AsyncResult.isSuccess(result)
    ? referenceLink(source.reference, result.value)
    : undefined
}

type ItemState = { readonly icon: IconName; readonly label: string }

const issueStates = {
  Open: { icon: 'issueOpen', label: 'Open' },
  Completed: { icon: 'circleCheck', label: 'Closed' },
  NotPlanned: { icon: 'issueNotPlanned', label: 'Not planned' },
} satisfies Record<Extract<Item, { _tag: 'Issue' }>['state'], ItemState>

const pullRequestStates = {
  Open: { icon: 'pullRequest', label: 'Open' },
  Draft: { icon: 'pullRequestDraft', label: 'Draft' },
  Merged: { icon: 'pullRequestMerged', label: 'Merged' },
  Closed: { icon: 'pullRequestClosed', label: 'Closed' },
} satisfies Record<Extract<Item, { _tag: 'PullRequest' }>['state'], ItemState>

const actions: Record<Entry['action'], string> = {
  Opened: 'opened',
  Commented: 'commented',
  Approved: 'approved',
  RequestedChanges: 'requested changes',
  Reviewed: 'reviewed',
  Committed: 'committed',
}

const separator = (h: H) => h.span.attr('aria-hidden', 'true').children('·')

const itemLabel = (h: H, item: Exclude<Item, { _tag: 'Commit' }>) => {
  const state = item._tag === 'Issue' ? issueStates[item.state] : pullRequestStates[item.state]

  return [
    h.span.children(`#${item.number}`),
    separator(h),
    h.span
      .class('github-card-state')
      .attr('data-state', item.state)
      .children(icon(h, state.icon), state.label),
  ]
}

const cardHeader = (h: H, { repository, item }: GitHubPreview) =>
  h.div
    .class('github-card-header')
    .children(
      h.span.class('github-card-repository').children(repository),
      item._tag === 'Commit'
        ? [icon(h, 'commit'), h.code.children(item.sha.slice(0, 7))]
        : itemLabel(h, item),
    )

const avatar = (h: H, author: Entry['author']) =>
  author?.avatarUrl === null || author?.avatarUrl === undefined
    ? h.span.class('github-avatar').attr('aria-hidden', 'true')
    : h.img
        .class('github-avatar')
        .attrs({ src: author.avatarUrl, alt: '', referrerpolicy: 'no-referrer' })

const cardAuthor = (h: H, { entry, checkedAt }: GitHubPreview) =>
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
    )

const cardText = (h: H, { entry }: GitHubPreview) =>
  entry.text !== '' &&
  h.p
    .class(entry.action === 'Opened' || entry.action === 'Committed' ? 'github-card-title' : '')
    .children(entry.text)

const cardBody = (h: H, preview: GitHubPreview) =>
  preview.entry.action === 'Opened' || preview.entry.action === 'Committed'
    ? [cardHeader(h, preview), cardText(h, preview), cardAuthor(h, preview)]
    : [cardHeader(h, preview), cardAuthor(h, preview), cardText(h, preview)]

const cardContent = (
  h: H,
  url: string,
  preview: AsyncResult.AsyncResult<GitHubPreview, WorkspaceError> | undefined,
) => {
  if (preview !== undefined && AsyncResult.isSuccess(preview)) {
    return cardBody(h, preview.value)
  }

  return preview !== undefined && AsyncResult.isFailure(preview)
    ? h.p.class('github-card-status').children(url)
    : h.p.class('github-card-status').children('Loading…')
}

const GitHubLinkNoDeps = Html.component({
  name: 'GitHubLink',
  props: Schema.Struct({
    thread: ThreadId,
    label: Schema.optionalKey(Schema.String),
    title: Schema.optional(Schema.String),
    source: GitHubLinkSource,
  }),
  slots: ['label'],
  model: Schema.Struct({ open: Schema.Boolean }),
  message: GitHubLinkMessage,
  queries: {
    remote: {
      queryMany: GetThreadGitHubRemote,
      args: ({ props }) =>
        props.source._tag === 'Reference' && needsRemote(props.source.reference)
          ? [{ id: props.thread }]
          : [],
    },
    preview: {
      queryMany: GetGitHubPreview,
      args: ({ props, model, queries }) => {
        const target = model.open ? resolvedLink(props.source, queries.remote)?.target : undefined

        return target === undefined ? [] : [target]
      },
    },
  },
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpenCard: ($) => $.evolve({ open: true }),
    RequestedCloseCard: ($) => $.evolve({ open: false }),
  },
  view: (h, { open }) => {
    const link = resolvedLink(h.props.source, h.queries.remote)
    const label = h.props.label ?? h.slots.label

    if (link === undefined) {
      return h.span.children(label)
    }

    const anchor = h.a
      .class('message-link')
      .attrs({ ...outbound, href: link.url, title: h.props.title })
      .children(gitHubMark(h), label)

    if (link.target === undefined) {
      return anchor
    }

    return PreviewCard(h, {
      key: 'preview',
      props: { open, side: 'bottom', align: 'start', sideOffset: 6, collisionPadding: 8 },
      onEmit: {
        RequestedOpen: () => GitHubLinkMessage.RequestedOpenCard(),
        RequestedClose: () => GitHubLinkMessage.RequestedCloseCard(),
        Settled: () => undefined,
      },
      view: (previewCard) =>
        h.span.class('github-link').children(
          previewCard.trigger({
            element: anchor,
            delay: 120,
            closeDelay: 150,
          }),
          previewCard
            .portal(h.div.class('github-card-portal'))
            ?.children(
              previewCard
                .positioner(h.div.class('github-card-positioner'))
                .children(
                  previewCard
                    .popup(h.div.class('github-card'))
                    .children(cardContent(h, link.url, h.queries.preview[0]?.result)),
                ),
            ),
        ),
    })
  },
})

export const GitHubLink = GitHubLinkNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetThreadGitHubRemote.layer, GetGitHubPreview.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
