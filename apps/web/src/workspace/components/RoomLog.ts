import { ThreadId } from '@harness/contracts/ids'
import { RoomPost, RoomPostId, RoomSummary } from '@harness/contracts/room'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Function, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import type { RoomPart, RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { WatchRoom } from '../../queries/WatchRoom.ts'
import { joinedOlderPosts, roomRows, withAcceptedPosts } from '../room-log-rows.ts'
import { OutgoingPost, RoomKey } from '../room-panel.ts'
import type { WatchedRoom } from '../services/RoomWatch.ts'
import { isReconnecting } from '../workspace-connection.ts'
import { RoomLogWindow } from './RoomLogWindow.ts'
import { outgoingLabel, outgoingRoomPost, roomPostLabel, roomPostRow } from './RoomPostRow.ts'
import { PromptFolds } from './UserMessage.ts'

const posts = Schema.declare(Schema.is(Schema.Array(RoomPost)), {
  toEquivalence: () => Object.is,
})

const RoomLogProps = Schema.Struct({
  key: RoomKey,
  posts,
  threads: Schema.Array(ThreadSummary),
  members: Schema.Array(ThreadSummary),
  total: Schema.Natural,
  hasOlder: Schema.Boolean,
  olderStatus: Schema.Literals(['Idle', 'Loading', 'Failed']),
  outgoing: Schema.NullOr(OutgoingPost),
  resending: Schema.NullOr(RoomPostId),
  live: Schema.Boolean,
})

type Props = typeof RoomLogProps.Type

const RoomLogModel = Schema.Struct({
  visible: Schema.Array(Schema.String),
  atEnd: Schema.Boolean,
  seen: Schema.Natural,
  jump: Schema.Natural,
})

const postActions = {
  PickedThread: { id: ThreadId },
  RequestedResend: { post: RoomPostId },
  RequestedRetry: { post: RoomPostId },
  RequestedEdit: { post: RoomPostId },
  RequestedDiscard: { post: RoomPostId },
}

const RoomLogEvents = UiSchema.TaggedEnum({
  RequestedOlder: { before: Schema.Natural },
  ...postActions,
})

const RoomLogMessage = UiSchema.TaggedEnum({
  ScrolledPosts: {
    visible: RoomLogModel.fields.visible,
    first: Schema.Natural,
    atEnd: Schema.Boolean,
  },
  ClickedJump: {},
  RetriedOlder: {},
  ...postActions,
})

type LogH = Html.H<typeof RoomLogMessage.Type>

const picked = (id: ThreadId) => RoomLogMessage.PickedThread({ id })

const saved = (
  h: LogH,
  post: RoomPost,
  consecutive: boolean,
  newDay: boolean,
  threads: Props['threads'],
  members: Props['members'],
  live: boolean,
  resending: boolean,
) =>
  roomPostRow(h, { post, consecutive, newDay }, threads, members, {
    picked,
    resend: live ? RoomLogMessage.RequestedResend({ post: post.id }) : undefined,
    resending,
  })

const postKeys = Function.memoize((posts: Props['posts']) => posts.map(({ id }) => id))

const keysWithOutgoing = Function.memoize((posts: Props['posts']) =>
  Function.memoize(({ request }: typeof OutgoingPost.Type) => [...postKeys(posts), request.post]),
)

const olderPosts = (h: LogH, status: Props['olderStatus']) => {
  if (status === 'Loading') {
    return h.div
      .class('room-older room-loading')
      .attrs({ role: 'progressbar', 'aria-label': 'Loading older posts' })
  }

  return (
    status === 'Failed' &&
    h.div.class('room-older').children(
      h.span.attr('role', 'alert').children('Could not load older posts.'),
      h.button
        .class(buttonClass({ variant: 'secondary', size: 'xs' }))
        .attr('type', 'button')
        .on('click', RoomLogMessage.RetriedOlder())
        .children('Try again'),
    )
  )
}

const positions = Function.memoize(
  (keys: ReadonlyArray<string>) => new Map(keys.map((key, index) => [key, index])),
)

const shownIndices = (keys: ReadonlyArray<string>, visible: ReadonlyArray<string>) => {
  const indices = visible.flatMap((key) => positions(keys).get(key) ?? [])

  return indices.length > 0
    ? indices
    : keys.slice(-14).map((_, slot, page) => keys.length - page.length + slot)
}

const postList = (h: LogH, props: Props, model: typeof RoomLogModel.Type) => {
  const { posts, outgoing, threads, members, total, live, resending, hasOlder } = props
  const rows = roomRows(posts)
  const keys = outgoing ? keysWithOutgoing(posts)(outgoing) : postKeys(posts)
  const indices = shownIndices(keys, model.visible)
  const setSize = String(total + (outgoing ? 1 : 0))

  const item = (index: number) => {
    const row = rows[index]
    const li = h.li.class('room-post').attr('aria-setsize', setSize)

    if (row) {
      const { post, consecutive, newDay } = row

      return li
        .key(post.id)
        .attrs({
          'aria-posinset': String(post.sequence),
          'aria-label': roomPostLabel(post, threads),
          'data-follows': consecutive ? '' : undefined,
        })
        .children(
          h.lazy(saved, post, consecutive, newDay, threads, members, live, resending !== null),
        )
    }

    if (!outgoing) {
      return undefined
    }

    const post = outgoing.request.post

    return li
      .key(post)
      .attrs({ 'aria-posinset': setSize, 'aria-label': outgoingLabel(outgoing, threads) })
      .children(
        outgoingRoomPost(h, outgoing, threads, picked, {
          retry: live ? RoomLogMessage.RequestedRetry({ post }) : undefined,
          edit: RoomLogMessage.RequestedEdit({ post }),
          discard: RoomLogMessage.RequestedDiscard({ post }),
        }),
      )
  }

  return h.div
    .class('room-scroll')
    .attr('tabindex', '0')
    .children(
      olderPosts(h, props.olderStatus),
      h.ol
        .class('room-posts')
        .attrs({ 'aria-label': 'Posts', role: 'list' })
        .onMount(
          RoomLogWindow({ keys, indices, jump: model.jump, hasOlder, total }).pipe(
            Mount.map((window) => RoomLogMessage.ScrolledPosts(window)),
          ),
        )
        .children(indices.map(item)),
    )
}

const jumpLabel = (unseen: number) => {
  if (unseen < 1) {
    return 'Jump to latest'
  }

  return unseen === 1 ? '1 new post' : `${unseen} new posts`
}

const jumpButton = (h: LogH, unseen: number) =>
  h.div
    .class('jump-latest')
    .attr('data-open', '')
    .children(
      h.button
        .class('jump-latest-button', buttonClass({ variant: 'secondary', size: 'xs' }))
        .attr('type', 'button')
        .on('click', RoomLogMessage.ClickedJump())
        .children(icon(h, 'chevronDown'), jumpLabel(unseen)),
    )

export const RoomLog = Html.component({
  name: 'RoomLog',
  props: RoomLogProps,
  model: RoomLogModel,
  message: RoomLogMessage,
  events: RoomLogEvents,
}).make({
  init: ($) => ({ atEnd: true, seen: $.props.total, jump: 0, visible: [] }),
  update: {
    ScrolledPosts: ($, { first, atEnd, visible }) => {
      const { hasOlder, olderStatus, posts, total } = $.props
      const before = posts[0]?.sequence
      const seen = atEnd ? total : $.model.seen
      const request = hasOlder && olderStatus === 'Idle' && first < 10 && before !== undefined

      const step = $.evolve({ atEnd, seen, visible })

      return request ? step.emit(RoomLogEvents.RequestedOlder({ before })) : step
    },
    RetriedOlder: ($) => {
      const before = $.props.posts[0]?.sequence

      return before !== undefined && $.props.olderStatus === 'Failed'
        ? $.emit(RoomLogEvents.RequestedOlder({ before }))
        : $.model
    },
    ClickedJump: ($) => $.evolve({ atEnd: true, seen: $.props.total, jump: (jump) => jump + 1 }),
    PickedThread: ($, action) => $.emit(action),
    RequestedResend: ($, action) => $.emit(action),
    RequestedRetry: ($, action) => $.emit(action),
    RequestedEdit: ($, action) => $.emit(action),
    RequestedDiscard: ($, action) => $.emit(action),
  },
  view: (h, model) =>
    h.div
      .class('room-log')
      .children(
        h.props.posts.length === 0 && !h.props.outgoing
          ? h.p.class('room-empty').children('No posts yet.')
          : PromptFolds(h, { key: h.props.key, view: () => postList(h, h.props, model) }),
        !model.atEnd && jumpButton(h, h.props.total - model.seen),
      ),
})

const ReloadRoom = Command.make('workspace/ReloadRoom', { args: RoomSummary.fields }, (target) =>
  WatchRoom.invalidate(target).pipe(Effect.as(Component.noop)),
)

const RoomLoadFailure = Html.component({
  name: 'RoomLoadFailure',
  props: RoomSummary,
  model: Schema.Struct({}),
  message: Schema.Literal('RetriedLoad'),
}).make({
  init: () => ({}),
  update: ($) => $.run(ReloadRoom.make($.props)),
  view: (h) =>
    h.div.class('room-log room-error').children(
      h.span.attr('role', 'alert').children('Could not load the room.'),
      h.button
        .class(buttonClass({ variant: 'secondary', size: 'xs' }))
        .attr('type', 'button')
        .on('click', 'RetriedLoad')
        .children('Try again'),
    ),
})

const prefixed = Function.memoize((older: Props['posts']) =>
  Function.memoize((recent: Props['posts']) => [...older, ...recent]),
)

type Page = Extract<WatchedRoom, { _tag: 'Opened' }>

const logPage = ({ key, state: { rooms } }: RoomView, page: Page) => {
  const older = joinedOlderPosts(key, page, rooms.older)
  const recent = withAcceptedPosts(page, rooms.accepted[key])
  const posts = older?.posts.length ? prefixed(older.posts)(recent) : recent

  return {
    posts,
    total: posts.at(-1)?.sequence ?? page.total,
    hasOlder: older?.hasMore ?? page.hasOlder,
    olderStatus: older?.status ?? 'Idle',
  }
}

const logProps = (view: RoomView, page: Page): Props => {
  const { key, queries, workspace, members, state } = view
  const { rooms } = state
  const log = logPage(view, page)
  const outgoing = rooms.drafts[key]?.outgoing
  const echoed = outgoing && positions(postKeys(log.posts)).has(outgoing.request.post)

  return {
    key,
    ...log,
    threads: workspace.threads,
    members,
    outgoing: echoed ? null : (outgoing ?? null),
    resending: rooms.resending,
    live:
      !workspace.preview &&
      !isReconnecting(queries.workspace) &&
      !page.reconnecting &&
      page.settings.collaboration,
  }
}

export const roomLog = (h: H, view: RoomView): RoomPart => {
  const { key, target, queries } = view
  const { room } = queries

  if (AsyncResult.isInitial(room)) {
    return h.div
      .class('room-log room-loading')
      .attrs({ role: 'progressbar', 'aria-label': 'Loading the room' })
  }

  if (AsyncResult.isFailure(room)) {
    return RoomLoadFailure(h, { key, props: target })
  }

  const page = room.value

  if (page._tag === 'Off') {
    return undefined
  }

  return RoomLog(h, {
    key: JSON.stringify([key, page.posts[0]?.sequence ?? 1]),
    props: logProps(view, page),
    onEmit: {
      RequestedOlder: ({ before }) => AppMessage.RequestedOlderPosts({ key, before }),
      PickedThread: ({ id }) => AppMessage.PickedThread({ id }),
      RequestedResend: ({ post }) => AppMessage.ResentRoomPost({ key, post }),
      RequestedRetry: ({ post }) => AppMessage.RetriedRoomPost({ key, post }),
      RequestedEdit: ({ post }) => AppMessage.ReopenedRoomPost({ key, post }),
      RequestedDiscard: ({ post }) => AppMessage.DiscardedRoomPost({ key, post }),
    },
  })
}
