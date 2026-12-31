import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, Mount, Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Positioning } from 'effect/ui/kit'

import { RecentThreads } from '../../queries/GetRecentThread.ts'
import { GetThread } from '../../queries/GetThread.ts'
import { hoveredThread } from '../hovered-thread.ts'
import { ThreadExcerpt, ThreadWords, threadExcerpt } from '../thread-excerpt.ts'
import {
  clipsTitle,
  pointerMoves,
  pointerPlaces,
  sidebarGestures,
  threadRowId,
} from '../thread-row-gestures.ts'
import { PreviewedThread, threadPreview } from './ThreadPreview.ts'

const ThreadPreviewTarget = Schema.Struct({ ...PreviewedThread.fields, read: GetThread.args })

export type ThreadPreviewTarget = typeof ThreadPreviewTarget.Type

const ThreadPreviewCardModel = Schema.Struct({
  open: Schema.Boolean,
  shown: Schema.NullOr(Schema.Struct({ ...PreviewedThread.fields, clipped: Schema.Boolean })),
  received: Schema.NullOr(
    Schema.Struct({
      id: ThreadId,
      excerpt: Schema.NullOr(ThreadExcerpt),
      cachedSequence: Schema.optionalKey(Schema.Natural),
    }),
  ),
  reserved: Schema.Boolean,
  onRow: Schema.Boolean,
  quietUntil: Schema.NullOr(Schema.Literals(['NextRow', 'PointerMoves'])),
})

type Model = typeof ThreadPreviewCardModel.Type

const Message = UiSchema.TaggedEnum({
  ChangedTarget: { moved: Schema.Boolean },
  RestedOnRow: { id: ThreadId, clipped: Schema.Boolean },
  StartedRead: {
    id: ThreadId,
    cached: Schema.NullOr(Schema.Struct({ sequence: Schema.Natural, words: ThreadWords })),
  },
  RetryingRead: { id: ThreadId, generation: Schema.Natural },
  ReceivedExcerpt: { id: ThreadId, excerpt: Schema.NullOr(ThreadExcerpt) },
  EndedRead: { id: ThreadId },
  PressedPointer: {},
  Dismissed: {},
  MovedPointer: {},
  MovedOnRow: { id: ThreadId, place: Schema.Literals(['Row', 'Controls', 'Outside']) },
  LeftRows: {},
})

const targetId = ({ target }: { readonly target: ThreadPreviewTarget | null }) =>
  target?.thread.id ?? null

const gestureMessages = {
  Pressed: Message.PressedPointer(),
  Typed: Message.Dismissed(),
  Scrolled: Message.Dismissed(),
}

const watchGestures = Subscription.make(
  'thread-preview-gestures',
  Stream.map(sidebarGestures, (gesture) => gestureMessages[gesture]),
)

const watchRow = (id: ThreadId) =>
  Subscription.make('thread-preview-row', [id], () =>
    Stream.map(pointerPlaces(id), (place) => Message.MovedOnRow({ id, place })),
  )

const restOnRow = (id: ThreadId, { open }: Model) =>
  Subscription.make('thread-preview-rest', [id], () =>
    Stream.fromEffect(
      Effect.sleep(open ? 0 : '800 millis').pipe(
        Effect.andThen(Effect.sync(() => Message.RestedOnRow({ id, clipped: clipsTitle(id) }))),
      ),
    ),
  )

const receiveExcerpt = (
  { id, preview, generation }: ThreadPreviewTarget['read'],
  detail: ThreadDetail,
) => {
  const excerpt = threadExcerpt(detail)

  return Effect.as(
    preview
      ? Effect.void
      : Effect.flatMap(RecentThreads, (recent) =>
          recent.rememberExcerpt(detail, excerpt, generation),
        ),
    Message.ReceivedExcerpt({ id, excerpt }),
  )
}

const followExcerpt = (read: ThreadPreviewTarget['read']) =>
  hoveredThread(read).pipe(
    Stream.filter(
      (result) =>
        !AsyncResult.isInitial(result) &&
        !(AsyncResult.isSuccess(result) && (result.waiting || result.value.retrying)),
    ),
    Stream.mapEffect((result) =>
      AsyncResult.isSuccess(result) && result.value.id === read.id
        ? receiveExcerpt(read, result.value)
        : Effect.succeed(Message.ReceivedExcerpt({ id: read.id, excerpt: null })),
    ),
    Stream.changes,
  )

const readExcerpt = ({ read, thread }: ThreadPreviewTarget) => {
  const generation = read.generation ?? 0

  return Subscription.make('thread-preview-read', [read.id, read.preview, generation], () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const recent = yield* RecentThreads

        const retries = read.preview
          ? Stream.empty
          : yield* recent.excerptRetries(read.id, generation)

        const cached = read.preview
          ? null
          : yield* recent.getExcerpt(read.id, thread.lifecycleSequence)

        const live = followExcerpt(read).pipe(
          Stream.merge(
            Stream.map(retries, (retry) => Message.RetryingRead(retry)),
            {
              haltStrategy: 'left',
            },
          ),
        )

        return Stream.succeed(Message.StartedRead({ id: read.id, cached })).pipe(
          Stream.concat(live),
          Stream.concat(Stream.succeed(Message.EndedRead({ id: read.id }))),
        )
      }),
    ),
  )
}

const leaveRows = Subscription.make(
  'thread-preview-leave',
  Stream.fromEffect(Effect.as(Effect.sleep('100 millis'), Message.LeftRows())),
)

const resume = Subscription.make(
  'thread-preview-resume',
  Stream.map(pointerMoves, () => Message.MovedPointer()),
)

const besideRow = (id: ThreadId) =>
  Positioning.trackArgs(
    {
      align: 'start',
      sideOffset: 14,
      collisionPadding: 8,
      collisionAvoidance: { side: 'none', align: 'shift', fallbackAxisSide: 'none' },
    },
    { side: 'right', anchorSelector: `[id="${threadRowId(id)}"]` },
  )

const listenedTarget = ({ quietUntil, onRow }: Model, target: ThreadPreviewTarget | null) =>
  quietUntil === null && onRow ? target : null

const shows = ({ open, shown }: Model, { thread }: ThreadPreviewTarget) =>
  open && shown?.thread.id === thread.id

const readingFor = (shown: NonNullable<Model['shown']>, received: Model['received']) =>
  received?.id === shown.thread.id &&
  (received.cachedSequence === undefined ||
    received.cachedSequence === shown.thread.lifecycleSequence)
    ? received.excerpt
    : ('Pending' as const)

export const ThreadPreviewCard = Html.component({
  name: 'ThreadPreviewCard',
  props: Schema.Struct({
    target: Schema.NullOr(ThreadPreviewTarget),
    now: Schema.NullOr(Schema.Number),
  }),
  model: ThreadPreviewCardModel,
  message: Message,
  events: UiSchema.TaggedEnum({ LeftRow: { id: ThreadId } }),
}).make({
  init: () => ({
    open: false,
    shown: null,
    received: null,
    reserved: false,
    onRow: false,
    quietUntil: null,
  }),
  onPropsChange: (props, previous) =>
    Message.ChangedTarget({ moved: targetId(props) !== targetId(previous) }),
  update: {
    ChangedTarget: ($, { moved }) => {
      const { target } = $.props

      return $.evolve({
        shown: (shown) =>
          shown !== null && target?.thread.id === shown.thread.id
            ? { thread: target.thread, badge: target.badge, clipped: shown.clipped }
            : shown,
        onRow: (onRow) => onRow && !moved,
        quietUntil: (quiet) => (moved && quiet === 'NextRow' ? null : quiet),
      })
    },
    RestedOnRow: ($, { id, clipped }) => {
      const { target } = $.props

      if (target?.thread.id !== id || listenedTarget($.model, target) === null) {
        return $.model
      }

      return $.evolve({
        open: true,
        shown: { thread: target.thread, badge: target.badge, clipped },
        reserved: $.model.received?.id !== id,
      })
    },
    StartedRead: ($, { id, cached }) =>
      targetId($.props) === id
        ? $.evolve({
            received: cached && {
              id,
              excerpt: { ...cached.words, branch: null, question: null },
              cachedSequence: cached.sequence,
            },
          })
        : $.model,
    RetryingRead: ($, { id, generation }) => {
      const read = $.props.target?.read
      const { received } = $.model

      return read?.id === id &&
        !read.preview &&
        (read.generation ?? 0) === generation &&
        received?.id === id &&
        received.cachedSequence !== undefined
        ? $.evolve({ received: null })
        : $.model
    },
    ReceivedExcerpt: ($, { id, excerpt }) =>
      targetId($.props) === id ? $.evolve({ received: { id, excerpt } }) : $.model,
    EndedRead: ($, { id }) =>
      targetId($.props) === id ? $.evolve({ open: false, quietUntil: 'PointerMoves' }) : $.model,
    PressedPointer: ($) => $.evolve({ open: false, quietUntil: 'NextRow' }),
    Dismissed: ($) =>
      $.evolve({ open: false, quietUntil: (quiet) => quiet ?? ('PointerMoves' as const) }),
    MovedPointer: ($) =>
      $.evolve({ quietUntil: (quiet) => (quiet === 'PointerMoves' ? null : quiet) }),
    MovedOnRow: ($, { id, place }) => {
      if (targetId($.props) !== id) {
        return $.model
      }

      return place === 'Outside'
        ? $.emit({ _tag: 'LeftRow', id })
        : $.evolve({ onRow: place === 'Row', open: (open) => open && place === 'Row' })
    },
    LeftRows: ($) => $.evolve({ open: false }),
  },
  subscriptions: ({ model, props: { target } }) => {
    const listened = listenedTarget(model, target)

    return [
      (target !== null || model.open) && watchGestures,
      model.quietUntil === 'PointerMoves' && resume,
      model.open && target === null && leaveRows,
      target !== null && watchRow(target.thread.id),
      listened !== null && !shows(model, listened) && restOnRow(listened.thread.id, model),
      listened !== null && readExcerpt(listened),
    ]
  },
  view: (h, { open, shown, received, reserved }) =>
    h.div.class('thread-preview-host').children(
      open &&
        shown !== null &&
        h.div
          .class('thread-preview-positioner')
          .attr('aria-hidden', 'true')
          .popover('manual', true)
          .onMount(
            Positioning.TrackPosition(besideRow(shown.thread.id)).pipe(
              Mount.map(() => Component.noop),
            ),
          )
          .children(
            h.div
              .class('thread-preview')
              .attr('data-reserved', reserved ? '' : undefined)
              .children(threadPreview(h, shown, readingFor(shown, received), h.props.now)),
          ),
    ),
})
