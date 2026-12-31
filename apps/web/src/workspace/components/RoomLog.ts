import { ThreadId } from '@harness/contracts/ids'
import { RoomPost, RoomPostId, RoomSummary } from '@harness/contracts/room'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Function, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { ReturnFocus } from '#components/ReturnFocus'

import type { RoomPart, RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { WatchRoom } from '../../queries/WatchRoom.ts'
import { roomAccess } from '../room-draft.ts'
import { collaborationOff } from '../room-failure.ts'
import { activeRoomResends, roomLogPosts, roomRows } from '../room-log-rows.ts'
import { OutgoingPost, RoomKey, RoomPanel } from '../room-panel.ts'
import { roomPostIndex } from '../room-post-index.ts'
import type { WatchedRoom } from '../services/RoomWatch.ts'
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
  resends: RoomPanel.fields.resends,
  readOnly: Schema.Boolean,
  offline: Schema.Boolean,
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
  hint: string | undefined,
  error: Props['resends'][number]['error'],
) =>
  roomPostRow(h, { post, consecutive, newDay }, threads, members, {
    picked,
    resend: RoomLogMessage.RequestedResend({ post: post.id }),
    hint,
    error,
  })

const keysWithOutgoing = Function.memoize((posts: Props['posts']) =>
  Function.memoize(({ request }: typeof OutgoingPost.Type) => [
    ...roomPostIndex(posts).keys,
    request.post,
  ]),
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

const shownIndices = ({ posts, outgoing }: Props, { visible, atEnd }: typeof RoomLogModel.Type) => {
  const index = roomPostIndex(posts)
  const count = posts.length + (outgoing ? 1 : 0)

  const indices = visible.flatMap((key) =>
    key === outgoing?.request.post ? posts.length : (index.get(key) ?? []),
  )

  if (indices.length > 0) {
    return indices
  }

  const length = Math.min(14, count)
  const start = atEnd ? count - length : 0

  return Array.from({ length }, (_, slot) => start + slot)
}

const shownRow = (posts: Props['posts'], index: number) => {
  const post = posts[index]

  if (!post) {
    return
  }

  const previous = posts[index - 1]

  return roomRows(previous ? [previous, post] : [post]).at(-1)
}

const postingHint = ({ offline, readOnly }: Props) => {
  if (offline) {
    return 'Waiting for the connection'
  }

  return readOnly ? collaborationOff : undefined
}

const logViewport = (h: LogH) => h.div.class('room-scroll').attr('tabindex', '0')

const postList = (h: LogH, props: Props, model: typeof RoomLogModel.Type) => {
  const { posts, outgoing, threads, members, total, resending, hasOlder } = props
  const hint = postingHint(props)
  const resendHint = hint ?? (resending ? 'Sending the last post' : undefined)
  const index = roomPostIndex(posts)
  const keys = outgoing ? keysWithOutgoing(posts)(outgoing) : index.keys
  const indices = shownIndices(props, model)
  const setSize = String(total + (outgoing ? 1 : 0))

  const item = (index: number) => {
    const row = shownRow(posts, index)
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
          h.lazy(
            saved,
            post,
            consecutive,
            newDay,
            threads,
            members,
            resendHint,
            props.resends.find((item) => item.post === post.id)?.error ?? null,
          ),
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
          hint,
          editHint: props.readOnly ? hint : undefined,
          retry: RoomLogMessage.RequestedRetry({ post }),
          edit: RoomLogMessage.RequestedEdit({ post }),
          discard: RoomLogMessage.RequestedDiscard({ post }),
        }),
      )
  }

  return logViewport(h).children(
    olderPosts(h, props.olderStatus),
    h.ol
      .class('room-posts')
      .attrs({ 'aria-label': 'Posts', role: 'list' })
      .onMount(
        RoomLogWindow({
          keys,
          prefix: index.prefix,
          indices,
          jump: model.jump,
          hasOlder,
          total,
        }).pipe(Mount.map((window) => RoomLogMessage.ScrolledPosts(window))),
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
        .onMount(ReturnFocus({ container: '.room-log', target: '.room-scroll' }))
        .on('mousedown', () => undefined, { preventDefault: 'always' })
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
          ? logViewport(h).children(h.p.class('room-empty').children('No posts yet.'))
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

type Page = Extract<WatchedRoom, { _tag: 'Opened' }>

const logPage = ({ key, state: { rooms } }: RoomView, page: Page) => {
  const { posts, older } = roomLogPosts(rooms, key, page)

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
  const { readOnly, reconnecting } = roomAccess(queries)
  const log = logPage(view, page)
  const outgoing = rooms.drafts[key]?.outgoing
  const echoed = outgoing && roomPostIndex(log.posts).get(outgoing.request.post) !== undefined

  return {
    key,
    ...log,
    threads: workspace.threads,
    members,
    outgoing: echoed ? null : (outgoing ?? null),
    resending: rooms.resending,
    resends: activeRoomResends(state, queries),
    readOnly,
    offline: workspace.preview || reconnecting,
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
    key: JSON.stringify([key, page.room]),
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
