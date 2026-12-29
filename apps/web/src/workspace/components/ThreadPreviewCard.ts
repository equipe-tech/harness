import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { PreviewCard } from 'effect/ui/kit'

import { GetThread } from '../../queries/GetThread.ts'
import { hoveredThread } from '../hovered-thread.ts'
import { ThreadExcerpt, threadExcerpt } from '../thread-excerpt.ts'
import {
  clipsTitle,
  leavesOf,
  pointerMoves,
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
  quietUntil: Schema.NullOr(Schema.Literals(['NextRow', 'PointerMoves'])),
  scrolls: Schema.Natural,
})

type Model = typeof ThreadPreviewCardModel.Type

const Message = UiSchema.TaggedEnum({
  ChangedTarget: { moved: Schema.Boolean },
  RestedOnRow: { id: ThreadId, clipped: Schema.Boolean },
  ReceivedExcerpt: { id: ThreadId, excerpt: Schema.NullOr(ThreadExcerpt) },
  PressedPointer: {},
  PressedKey: {},
  MovedPointer: {},
  ScrolledSidebar: {},
  LeftRow: { id: ThreadId },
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
    Stream.map(leavesOf(id), () => Message.LeftRow({ id })),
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
    hoveredThread(read).pipe(
      Stream.filter((result) => !AsyncResult.isInitial(result)),
      Stream.map((result) =>
        AsyncResult.isSuccess(result) && result.value.id === read.id
          ? threadExcerpt(result.value)
          : null,
      ),
      Stream.concat(Stream.succeed(null)),
      Stream.changes,
      Stream.map((excerpt) => Message.ReceivedExcerpt({ id: read.id, excerpt })),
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

const listenedTarget = ({ quietUntil }: Model, target: ThreadPreviewTarget | null) =>
  quietUntil === null ? target : null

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
        quietUntil: (quiet) => (moved && quiet === 'NextRow' ? null : quiet),
      })
    },
    RestedOnRow: ($, { id, clipped }) => {
      const { target } = $.props

      if (target?.thread.id !== id || $.model.quietUntil !== null) {
        return $.model
      }

      return $.evolve({
        open: true,
        shown: { thread: target.thread, badge: target.badge, clipped },
        reserved: $.model.received?.id !== id,
      })
    },
    ReceivedExcerpt: ($, { id, excerpt }) => {
      const { received } = $.model

      return targetId($.props) !== id || (excerpt === null && received?.id === id)
        ? $.model
        : $.evolve({ received: { id, excerpt } })
    },
    PressedPointer: ($) => $.evolve({ open: false, quietUntil: 'NextRow' }),
    PressedKey: ($) =>
      $.evolve({ open: false, quietUntil: (quiet) => quiet ?? ('PointerMoves' as const) }),
    MovedPointer: ($) =>
      $.evolve({ quietUntil: (quiet) => (quiet === 'PointerMoves' ? null : quiet) }),
    ScrolledSidebar: ($) => $.evolve({ open: false, scrolls: (scrolls) => scrolls + 1 }),
    LeftRow: ($, { id }) => (targetId($.props) === id ? $.emit({ _tag: 'LeftRow', id }) : $.model),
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
    PreviewCard(h, {
      key: 'thread-preview',
      props: {
        open,
        side: 'right',
        align: 'start',
        sideOffset: 14,
        collisionPadding: 8,
        collisionAvoidance: { side: 'none', align: 'shift', fallbackAxisSide: 'none' },
        ...(shown !== null && { anchor: threadRowId(shown.thread.id) }),
      },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => Message.PressedKey(),
        Settled: () => undefined,
      },
      view: (card) =>
        h.div.class('thread-preview-host').children(
          shown !== null &&
            card.portal(h.div.class('thread-preview-portal').attr('aria-hidden', 'true'))?.children(
              card.positioner(h.div.class('thread-preview-positioner')).children(
                card
                  .popup(h.div.class('thread-preview'))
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
        ),
    }),
})
