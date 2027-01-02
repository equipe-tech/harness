import type { GitHubRemote } from '@harness/contracts/github-links'
import { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import type { View } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { PreviewCard } from 'effect/ui/kit'

import { GetGitHubItem } from '../../queries/GetGitHubItem.ts'
import { GetGitHubPreview } from '../../queries/GetGitHubPreview.ts'
import { GetThreadGitHubRemote } from '../../queries/GetThreadGitHubRemote.ts'
import { followedItem } from '../followed-records.ts'
import { movedStatus, newestItem, openedPreview, shownItem, withItem } from '../github-item-view.ts'
import { linkFace, namesLocalRepository, searchedLinkLabel } from '../github-link-label.ts'
import {
  GitHubReference,
  gitHubUrlTarget,
  needsRemote,
  referenceLink,
  statusTargets,
} from '../github-links.ts'
import { RecordGitHubItem } from '../record-github-item.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { FollowedReader, FollowedRecords } from './FollowedPullRequests.ts'
import { gitHubCard } from './GitHubCard.ts'
import { referenceAnchor } from './GitHubReferenceAnchor.ts'

const GitHubLinkSource = Schema.TaggedUnion({
  Url: { url: Schema.String },
  Reference: { reference: GitHubReference },
})

type GitHubLinkSource = typeof GitHubLinkSource.Type

export const GitHubLinkMessage = UiSchema.TaggedEnum({
  RequestedOpenCard: {},
  RequestedCloseCard: {},
  ReadItem: {},
})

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

const readsRemote = (source: GitHubLinkSource, text: string) =>
  source._tag === 'Url' ? namesLocalRepository(source.url, text) : needsRemote(source.reference)

const knownRemote = (remote: RemoteEntries) => {
  const result = remote[0]?.result

  if (result === undefined || AsyncResult.isFailure(result)) {
    return null
  }

  return AsyncResult.isSuccess(result) ? result.value : undefined
}

const faceOf = (source: GitHubLinkSource, text: string, remote: RemoteEntries) =>
  source._tag === 'Url'
    ? {
        ...linkFace(source.url, text, knownRemote(remote)),
        searched: searchedLinkLabel(source.url, text),
      }
    : { label: text, chip: true, verified: true, searched: undefined }

const loaded = <A, E>(
  entries: ReadonlyArray<{ readonly result: AsyncResult.AsyncResult<A, E> }>,
) => {
  const result = entries[0]?.result

  return result !== undefined && AsyncResult.isSuccess(result)
    ? (result.value ?? undefined)
    : undefined
}

export const GitHubLinkNoDeps = Html.component({
  name: 'GitHubLink',
  props: Schema.Struct({
    thread: ThreadId,
    text: Schema.String,
    title: Schema.optional(Schema.String),
    source: GitHubLinkSource,
    followed: FollowedRecords,
  }),
  slots: ['label'],
  model: Schema.Struct({ open: Schema.Boolean }),
  message: GitHubLinkMessage,
  queries: {
    remote: {
      queryMany: GetThreadGitHubRemote,
      args: ({ props }) => (readsRemote(props.source, props.text) ? [{ id: props.thread }] : []),
    },
    status: {
      queryMany: GetGitHubItem,
      debounce: '400 millis',
      args: ({ props, queries }) => {
        const target = resolvedLink(props.source, queries.remote)?.target

        return props.followed === null || followedItem(props.followed, target) !== undefined
          ? []
          : statusTargets(target)
      },
      onChange: () => GitHubLinkMessage.ReadItem(),
    },
    preview: {
      queryMany: GetGitHubPreview,
      args: ({ props, model, queries }) => {
        const target = model.open ? resolvedLink(props.source, queries.remote)?.target : undefined

        return target === undefined ? [] : [target]
      },
      onChange: () => GitHubLinkMessage.ReadItem(),
    },
  },
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpenCard: ($) => $.evolve({ open: true }),
    RequestedCloseCard: ($) => $.evolve({ open: false }),
    ReadItem: ($) => {
      const { remote, status, preview } = $.queries
      const [target] = statusTargets(resolvedLink($.props.source, remote)?.target)
      const moved = movedStatus(loaded(status), loaded(preview))

      return target === undefined || moved === undefined
        ? $.model
        : $.run(RecordGitHubItem.make({ target, status: moved }).pipe(Command.asNoop))
    },
  },
  view: (h, { open }) => {
    const link = resolvedLink(h.props.source, h.queries.remote)
    const face = faceOf(h.props.source, h.props.text, h.queries.remote)
    const label = face.label ?? h.slots.label

    if (link === undefined) {
      return h.span.children(label)
    }

    const { url, target } = link
    const status = loaded(h.queries.status)
    const fetched = loaded(h.queries.preview)
    const shown = shownItem(followedItem(h.props.followed, target), newestItem(status, fetched))

    const anchor = referenceAnchor(
      h,
      {
        ...link,
        view: face.verified ? shown?.view : undefined,
        title: h.props.title,
        chip: face.chip,
        searched: face.searched,
      },
      label,
    )

    if (target === undefined) {
      return anchor
    }

    const preview = fetched ?? openedPreview(target, status)
    const failed = h.queries.preview.some(({ result }) => AsyncResult.isFailure(result))

    const card = gitHubCard(h, preview && withItem(preview, shown?.item), shown, failed && url)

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

const GitHubLink = GitHubLinkNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetThreadGitHubRemote.layer,
      GetGitHubItem.layer,
      GetGitHubPreview.layer,
      RecordGitHubItem.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)

type LinkProps = Omit<Parameters<typeof GitHubLinkNoDeps>[1]['props'], 'followed'>

export const gitHubLink = <M, R = never>(
  h: Html.H<M>,
  key: string,
  props: LinkProps,
  label?: View.Input<M, R>,
) =>
  FollowedReader(h, {
    key,
    view: ({ followed }) =>
      GitHubLink(h, { key: 'link', props: { ...props, followed }, slots: { label } }),
  })
