import type { GitHubRemote } from '@harness/contracts/github-links'
import { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { PreviewCard } from 'effect/ui/kit'

import { GetGitHubItem } from '../../queries/GetGitHubItem.ts'
import { GetGitHubPreview } from '../../queries/GetGitHubPreview.ts'
import { GetThreadGitHubRemote } from '../../queries/GetThreadGitHubRemote.ts'
import { itemView, newestItem, openedPreview, withItem } from '../github-item-view.ts'
import { GitHubReference, gitHubUrlTarget, needsRemote, referenceLink } from '../github-links.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { gitHubCard } from './GitHubCard.ts'
import { referenceAnchor } from './GitHubReferenceAnchor.ts'

const GitHubLinkSource = Schema.TaggedUnion({
  Url: { url: Schema.String },
  Reference: { reference: GitHubReference },
})

type GitHubLinkSource = typeof GitHubLinkSource.Type

const GitHubLinkMessage = UiSchema.TaggedEnum({ RequestedOpenCard: {}, RequestedCloseCard: {} })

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

const loaded = <A, E>(
  entries: ReadonlyArray<{ readonly result: AsyncResult.AsyncResult<A, E> }>,
) => {
  const result = entries[0]?.result

  return result !== undefined && AsyncResult.isSuccess(result)
    ? (result.value ?? undefined)
    : undefined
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
    status: {
      queryMany: GetGitHubItem,
      debounce: '400 millis',
      args: ({ props, queries }) => {
        const target = resolvedLink(props.source, queries.remote)?.target

        return target?._tag === 'Item'
          ? [{ owner: target.owner, name: target.name, number: target.number }]
          : []
      },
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

    const { url, target } = link
    const status = loaded(h.queries.status)
    const fetched = loaded(h.queries.preview)
    const newest = newestItem(status, fetched)
    const view = newest && itemView(newest.item, newest.pull)

    const anchor = referenceAnchor(
      h,
      { ...link, view, title: h.props.title, chip: h.props.label !== undefined },
      label,
    )

    if (target === undefined) {
      return anchor
    }

    const preview = fetched ?? openedPreview(target, status)
    const failed = h.queries.preview.some(({ result }) => AsyncResult.isFailure(result))

    const card = gitHubCard(
      h,
      preview && withItem(preview, newest?.item),
      newest?.pull,
      failed && url,
    )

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
                .children(previewCard.popup(h.div.class('github-card')).children(card)),
            ),
        ),
    })
  },
})

export const GitHubLink = GitHubLinkNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetThreadGitHubRemote.layer, GetGitHubItem.layer, GetGitHubPreview.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
