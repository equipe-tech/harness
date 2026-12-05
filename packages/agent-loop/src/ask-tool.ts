import { Question } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import type { ToolDefinition } from './tool-registry.ts'

const AskArguments = Schema.Struct({
  question: Question.fields.question,
  options: Schema.optionalKey(Question.fields.options),
})

export const askTool = {
  name: 'ask',
  description: 'Ask the user one question and wait for their answer. You may suggest options.',
  inputSchema: Schema.decodeUnknownSync(Schema.Json)(
    Schema.toJsonSchemaDocument(AskArguments).schema,
  ),
} satisfies ToolDefinition

export const decodeAsk = Schema.decodeUnknownOption(AskArguments, { onExcessProperty: 'error' })
