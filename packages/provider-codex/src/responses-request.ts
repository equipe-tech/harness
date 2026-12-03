import { createHash } from 'node:crypto'

import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import type { Schema } from 'effect'

const outcomeText = (outcome: ToolOutcome): string => {
  switch (outcome._tag) {
    case 'Completed':
      return typeof outcome.content === 'string' ? outcome.content : JSON.stringify(outcome.content)
    case 'Failed':
      return `Tool failed: ${outcome.message}`
    case 'Cancelled':
      return 'The tool call was cancelled.'
    case 'NotRunAfterRestart':
      return 'Restart stopped the tool before it ran.'
    case 'InterruptedByRestart':
      return 'Restart interrupted the tool. It may have partly run.'
  }
}

const assistantText = (text: string): Schema.Json => ({
  role: 'assistant',
  content: [{ type: 'output_text', text }],
})

const responseInput = (item: ResponseItem, model: string): ReadonlyArray<Schema.Json> => {
  switch (item._tag) {
    case 'AssistantText':
      return item.text ? [assistantText(item.text)] : []
    case 'Reasoning':
      if (item.signature?.model !== model) {
        return item.text ? [assistantText(item.text)] : []
      }

      return [
        {
          type: 'reasoning',
          encrypted_content: item.signature.value,
          summary: item.text ? [{ type: 'summary_text', text: item.text }] : [],
        },
      ]
    case 'ToolCall':
      return [
        {
          type: 'function_call',
          name: item.name,
          call_id: item.toolCallId,
          arguments: JSON.stringify(item.arguments),
          status: 'completed',
        },
      ]
  }
}

const messageInput = (message: ModelMessage, model: string): ReadonlyArray<Schema.Json> => {
  switch (message._tag) {
    case 'UserMessage':
    case 'RunNote':
      return [{ role: 'user', content: message.text }]
    case 'ModelResponse':
      return message.items.flatMap((item) => responseInput(item, model))
    case 'ToolResult':
      return [
        {
          type: 'function_call_output',
          call_id: message.toolCallId,
          output: outcomeText(message.outcome),
        },
      ]
  }
}

const efforts = {
  off: 'none',
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
} as const

export const responsesRequest = ({
  threadId,
  model,
  systemPrompt,
  messages,
  tools,
  thinking,
}: ModelRequest) => {
  const key = createHash('sha256').update(threadId).digest('hex')

  return {
    key,
    body: {
      model,
      instructions: systemPrompt,
      stream: true,
      store: false,
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: key,
      input: messages.flatMap((message) => messageInput(message, model)),
      tools: tools.map(({ name, description, inputSchema }) => ({
        type: 'function',
        name,
        description,
        parameters: inputSchema,
        strict: false,
      })),
      tool_choice: 'auto',
      parallel_tool_calls: true,
      text: { verbosity: 'low' },
      reasoning: { effort: efforts[thinking], summary: 'auto' },
    },
  }
}
