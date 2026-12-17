import type { ModelRequest, RequestImages, Speed } from '@harness/agent-loop/model-provider'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Schema } from 'effect'

import { MessagePhase } from './responses-phase.ts'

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
      return 'Restart interrupted the tool. It may have partly run, and a command process may still be running.'
  }
}

const encodePhase = Schema.encodeSync(MessagePhase)

const assistantText = (text: string, phase?: typeof MessagePhase.Type): Schema.Json => {
  const message = { role: 'assistant', content: [{ type: 'output_text', text }] }

  return phase === undefined ? message : { ...message, phase: encodePhase(phase) }
}

const freeformSource = (item: Extract<ResponseItem, { _tag: 'ToolCall' }>) => {
  const args = item.arguments

  return item.format === 'freeform' &&
    args !== null &&
    typeof args === 'object' &&
    'code' in args &&
    typeof args.code === 'string'
    ? args.code
    : undefined
}

const responseInput = (item: ResponseItem, model: string): ReadonlyArray<Schema.Json> => {
  switch (item._tag) {
    case 'AssistantText':
      return item.text ? [assistantText(item.text, item.phase)] : []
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
    case 'ToolCall': {
      const source = freeformSource(item)

      if (source !== undefined) {
        return [
          { type: 'custom_tool_call', call_id: item.toolCallId, name: item.name, input: source },
        ]
      }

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
}

const messageInput = (
  message: ModelMessage,
  model: string,
  images: RequestImages,
): ReadonlyArray<Schema.Json> => {
  switch (message._tag) {
    case 'UserMessage':
      return [
        {
          role: 'user',
          content:
            message.attachments.length === 0
              ? message.text
              : [
                  ...(/\S/u.test(message.text) ? [{ type: 'input_text', text: message.text }] : []),
                  ...message.attachments.map((attachment) => ({
                    type: 'input_image',
                    image_url: `data:${attachment.mediaType};base64,${images(attachment)}`,
                    detail: 'auto',
                  })),
                ],
        },
      ]
    case 'RunNote':
      return [{ role: 'user', content: message.text }]
    case 'ModelResponse':
      return message.items.flatMap((item) => responseInput(item, model))
    case 'ToolResult':
      return [
        {
          type: message.format === 'freeform' ? 'custom_tool_call_output' : 'function_call_output',
          call_id: message.toolCallId,
          output: outcomeText(message.outcome),
        },
      ]
  }
}

const serviceTiers: Record<Speed, 'priority' | 'ultrafast' | undefined> = {
  standard: undefined,
  fast: 'priority',
  ultrafast: 'ultrafast',
}

export const responsesRequest = (
  { threadId, model, systemPrompt, messages, tools, thinking, speed }: ModelRequest,
  images: RequestImages,
) => {
  const key = new Bun.CryptoHasher('sha256').update(threadId).digest('hex')

  return {
    key,
    body: {
      model,
      service_tier: serviceTiers[speed],
      stream: true,
      store: false,
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: key,
      input: [
        { role: 'developer', content: systemPrompt },
        ...messages.flatMap((message) => messageInput(message, model, images)),
      ],
      tools: tools.map(({ name, description, inputSchema, format }) =>
        format !== undefined
          ? { type: 'custom', name, description, format }
          : { type: 'function', name, description, parameters: inputSchema, strict: false },
      ),
      tool_choice: 'auto',
      parallel_tool_calls: true,
      text: { verbosity: 'low' },
      reasoning: { effort: thinking === 'off' ? 'none' : thinking, summary: 'auto' },
    },
  }
}
