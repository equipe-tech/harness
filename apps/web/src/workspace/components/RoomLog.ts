import { ThreadId } from '@harness/contracts/ids'
import { RoomPost, RoomPostId } from '@harness/contracts/room'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import type { RoomPart, RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { OutgoingPost, RoomKey } from '../room-panel.ts'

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

const RoomLogModel = Schema.Struct({
  atEnd: Schema.Boolean,
  seen: Schema.Natural,
  jump: Schema.Natural,
})

const RoomLogEvents = UiSchema.TaggedEnum({
  RequestedOlder: { before: Schema.Natural },
  PickedThread: { id: ThreadId },
  RequestedResend: { post: RoomPostId },
  RequestedRetry: { post: RoomPostId },
  RequestedEdit: { post: RoomPostId },
  RequestedDiscard: { post: RoomPostId },
})

export const RoomLog = Html.component({
  name: 'RoomLog',
  props: RoomLogProps,
  model: RoomLogModel,
  message: Schema.Never,
  events: RoomLogEvents,
}).make({
  init: ($) => ({ atEnd: true, seen: $.props.total, jump: 0 }),
  update: {},
  view: (h) => h.text(''),
})

export const roomLog = (_h: H, _view: RoomView): RoomPart => undefined
