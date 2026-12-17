import { Schema } from 'effect'

import { ToolCallId } from './ids.ts'
import { InputAttachments } from './input-attachment.ts'
import { Mentions } from './mention.ts'

export const ToolOutcome = Schema.TaggedUnion({
  Completed: { content: Schema.Json },
  Failed: { message: Schema.String },
  Cancelled: {},
  NotRunAfterRestart: {},
  InterruptedByRestart: {},
})

export type ToolOutcome = typeof ToolOutcome.Type

export const TurnItem = Schema.TaggedUnion({
  UserMessage: { text: Schema.String, attachments: InputAttachments, mentions: Mentions },
  AssistantText: {
    text: Schema.String,
    phase: Schema.optionalKey(Schema.Literals(['Commentary', 'PartialAnswer', 'FinalAnswer'])),
  },
  Reasoning: {
    text: Schema.String,
    signature: Schema.optionalKey(
      Schema.Struct({ model: Schema.NonEmptyString, value: Schema.NonEmptyString }),
    ),
  },
  ToolCall: {
    toolCallId: ToolCallId,
    name: Schema.NonEmptyString,
    arguments: Schema.Json,
    format: Schema.optionalKey(Schema.Literal('freeform')),
  },
  ToolResult: { toolCallId: ToolCallId, outcome: ToolOutcome },
})

export type TurnItem = typeof TurnItem.Type
