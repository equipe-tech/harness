import { Schema, Tuple } from 'effect'

import { InputId, ResponseId, RunId, ToolCallId } from './ids.ts'
import { ToolOutcome, TurnItem } from './turn-item.ts'

export const Delivery = Schema.Literals(['Interrupt', 'FollowUp'])

export type Delivery = typeof Delivery.Type

export const ThreadEventData = Schema.Union([
  Schema.TaggedStruct('InputQueued', { inputId: InputId, text: Schema.String, delivery: Delivery }),
  Schema.TaggedStruct('InputAccepted', { inputId: InputId, runId: RunId }),
  Schema.TaggedStruct('ItemCompleted', { runId: RunId, responseId: ResponseId, item: TurnItem }),
  Schema.TaggedStruct('ToolCallStarted', { runId: RunId, toolCallId: ToolCallId }),
  Schema.TaggedStruct('ToolCallFinished', {
    runId: RunId,
    toolCallId: ToolCallId,
    outcome: ToolOutcome,
  }),
  Schema.TaggedStruct('ProviderAccountBound', { runId: RunId, account: Schema.NonEmptyString }),
  Schema.TaggedStruct('ProviderAccountChanged', { runId: RunId }),
  Schema.TaggedStruct('RunCancelled', { runId: RunId }),
  Schema.TaggedStruct('RunEnded', { runId: RunId }),
]).pipe(Schema.toTaggedUnion('_tag'))

export type ThreadEventData = typeof ThreadEventData.Type

export const ThreadSequence = Schema.Int.check(Schema.isGreaterThan(0))

export const ThreadEvent = ThreadEventData.mapMembers(
  Tuple.map(Schema.fieldsAssign({ sequence: ThreadSequence })),
).pipe(Schema.toTaggedUnion('_tag'))

export type ThreadEvent = typeof ThreadEvent.Type
