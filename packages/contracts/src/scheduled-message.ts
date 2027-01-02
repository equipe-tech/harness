import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { InputId, ThreadId } from './ids.ts'
import { SubmittedMention } from './mention.ts'
import { SubmitThreadInput } from './thread-input.ts'
import { WorkspaceError } from './workspace-error.ts'

export const minimumIntervalMs = 60_000

export const MessageSchedule = Schema.TaggedUnion({
  Once: { at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 253_402_300_799_999 })) },
  Daily: {
    time: Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/u)),
    weekdays: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
  },
  Interval: {
    everyMs: Schema.Int.check(
      Schema.isBetween({ minimum: minimumIntervalMs, maximum: 31_536_000_000 }),
    ),
  },
})

export type MessageSchedule = typeof MessageSchedule.Type

const ScheduledMessageId = Schema.String.check(Schema.isUUID())

const ScheduledText = SubmitThreadInput.fields.text.check(Schema.isPattern(/\S/u))

export const DeliveryFailure = Schema.Literals([
  'Missed',
  'Archived',
  'Stopped',
  'Cancelled',
  'Checkout',
  'Settings',
  'Account',
  'Mentions',
  'UsageLimit',
  'RunFailed',
  'Unavailable',
])

export type DeliveryFailure = typeof DeliveryFailure.Type

export const DeliveryHold = Schema.Literals(['Running', 'Question', 'UsageLimit'])

export type DeliveryHold = typeof DeliveryHold.Type

export const ScheduledMessage = Schema.Struct({
  id: ScheduledMessageId,
  thread: ThreadId,
  text: Schema.String,
  mentions: Schema.Array(SubmittedMention),
  schedule: MessageSchedule,
  enabled: Schema.Boolean,
  nextAt: Schema.NullOr(Schema.Int),
  waiting: Schema.NullOr(Schema.Struct({ since: Schema.Int, on: Schema.NullOr(DeliveryHold) })),
  last: Schema.NullOr(
    Schema.Struct({
      at: Schema.Int,
      status: Schema.Literals(['Sent', 'Completed', 'Failed']),
      failure: Schema.NullOr(DeliveryFailure),
    }),
  ),
})

export type ScheduledMessage = typeof ScheduledMessage.Type

export const ScheduledMessageList = Schema.Struct({
  zone: Schema.String,
  messages: Schema.Array(ScheduledMessage),
})

export type ScheduledMessageList = typeof ScheduledMessageList.Type

const content = { text: ScheduledText, mentions: Schema.Array(SubmittedMention) }

export const ScheduleMessage = Schema.Struct({
  id: ScheduledMessageId,
  thread: ThreadId,
  ...content,
  schedule: MessageSchedule,
})

export type ScheduleMessage = typeof ScheduleMessage.Type

export const ScheduledMessageChange = Schema.TaggedUnion({
  Edit: {
    content: Schema.optionalKey(Schema.Struct(content)),
    schedule: Schema.optionalKey(MessageSchedule),
  },
  SetEnabled: { enabled: Schema.Boolean },
  SendNow: {},
  Remove: {},
})

export type ScheduledMessageChange = typeof ScheduledMessageChange.Type

export const ChangeScheduledMessage = Schema.Struct({
  id: ScheduledMessageId,
  change: ScheduledMessageChange,
})

export type ChangeScheduledMessage = typeof ChangeScheduledMessage.Type

export const ScheduledDelivery = Schema.Struct({
  slot: Schema.Int,
  inputId: InputId,
  text: Schema.String,
  mentions: Schema.Array(SubmittedMention),
})

export type ScheduledDelivery = typeof ScheduledDelivery.Type

const result = { success: ScheduledMessageList, error: WorkspaceError }

export const scheduledMessageRpcs = [
  Rpc.make('ListScheduledMessages', result),
  Rpc.make('ScheduleMessage', { payload: ScheduleMessage, ...result }),
  Rpc.make('ChangeScheduledMessage', { payload: ChangeScheduledMessage, ...result }),
] as const
