import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, Mount, Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Positioning } from 'effect/ui/kit'

import { GetThread } from '../../queries/GetThread.ts'
import { hoveredThread } from '../hovered-thread.ts'
import { ThreadExcerpt, threadExcerpt } from '../thread-excerpt.ts'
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
  received: Schema.NullOr(Schema.Struct({ id: ThreadId, excerpt: Schema.NullOr(ThreadExcerpt) })),
  reserved: Schema.Boolean,
  onRow: Schema.Boolean,
  quietUntil: Schema.NullOr(Schema.Literals(['NextRow', 'PointerMoves'])),
  scrolls: Schema.Natural,
})

type Model = typeof ThreadPreviewCardModel.Type

const Message = UiSchema.TaggedEnum({
  ChangedTarget: { moved: Schema.Boolean },
  RestedOnRow: { id: ThreadId, clipped: Schema.Boolean },
  StartedRead: {},
  ReceivedExcerpt: { id: ThreadId, excerpt: Schema.NullOr(ThreadExcerpt) },
  EndedRead: { id: ThreadId },
  PressedPointer: {},
  PressedKey: {},
  MovedPointer: {},
  ScrolledSidebar: {},
  MovedOnRow: { id: ThreadId, place: Schema.Literals(['Row', 'Controls', 'Outside']) },
  LeftRows: {},
})

const targetId = ({ target }: { readonly target: ThreadPreviewTarget | null }) =>
  target?.thread.id ?? null

const gestureMessages = {
  Pressed: Message.PressedPointer(),
  Typed: Message.PressedKey(),
  Scrolled: Message.ScrolledSidebar(),
}

const watchGestures = Subscription.make(
  'thread-preview-gestures',
  Stream.map(sidebarGestures, (gesture) => gestureMessages[gesture]),
)

const watchRow = (id: ThreadId) =>
  Subscription.make('thread-preview-row', [id], () =>
    Stream.map(pointerPlaces(id), (place) => Message.MovedOnRow({ id, place })),
  )

const restOnRow = (id: ThreadId, { open, scrolls }: Model) =>
  Subscription.make('thread-preview-rest', [id, scrolls], () =>
    Stream.fromEffect(
      Effect.sleep(open ? 0 : '800 millis').pipe(
        Effect.andThen(Effect.sync(() => Message.RestedOnRow({ id, clipped: clipsTitle(id) }))),
      ),
    ),
  )

const readExcerpt = ({ read }: ThreadPreviewTarget) =>
  Subscription.make('thread-preview-read', [read.id, read.preview, read.generation ?? 0], () =>
    Stream.succeed(Message.StartedRead()).pipe(
      Stream.concat(
        hoveredThread(read).pipe(
          Stream.filter((result) => !AsyncResult.isInitial(result)),
          Stream.map((result) =>
            AsyncResult.isSuccess(result) && result.value.id === read.id
              ? threadExcerpt(result.value)
              : null,
          ),
          Stream.changes,
          Stream.map((excerpt) => Message.ReceivedExcerpt({ id: read.id, excerpt })),
        ),
      ),
      Stream.concat(Stream.succeed(Message.EndedRead({ id: read.id }))),
    ),
  )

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
    scrolls: 0,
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
    StartedRead: ($) => $.evolve({ received: null }),
    ReceivedExcerpt: ($, { id, excerpt }) =>
      targetId($.props) === id ? $.evolve({ received: { id, excerpt } }) : $.model,
    EndedRead: ($, { id }) =>
      targetId($.props) === id ? $.evolve({ open: false, quietUntil: 'PointerMoves' }) : $.model,
    PressedPointer: ($) => $.evolve({ open: false, quietUntil: 'NextRow' }),
    PressedKey: ($) =>
      $.evolve({ open: false, quietUntil: (quiet) => quiet ?? ('PointerMoves' as const) }),
    MovedPointer: ($) =>
      $.evolve({ quietUntil: (quiet) => (quiet === 'PointerMoves' ? null : quiet) }),
    ScrolledSidebar: ($) => $.evolve({ open: false, scrolls: (scrolls) => scrolls + 1 }),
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
              .children(
                threadPreview(
                  h,
                  shown,
                  received?.id === shown.thread.id ? received.excerpt : 'Pending',
                  h.props.now,
                ),
              ),
          ),
    ),
})
