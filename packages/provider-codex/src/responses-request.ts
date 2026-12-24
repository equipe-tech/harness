import { hasRequestImages } from '@harness/agent-loop/model-provider'
import type { ModelRequest, RequestImages, Speed } from '@harness/agent-loop/model-provider'
import { requestMessageBatches } from '@harness/agent-loop/thread-projections'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import type { InputAttachment } from '@harness/contracts/input-attachment'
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
      return 'Restart interrupted the tool. It may have partly run, and a command process may still be running.'
  }
}

const assistantText = (text: string): Schema.Json => ({
  role: 'assistant',
  content: [{ type: 'output_text', text }],
})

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

const inputContent = (
  text: string,
  attachments: ReadonlyArray<InputAttachment> | undefined,
  images: RequestImages,
): Schema.Json =>
  attachments?.length
    ? [
        ...(/\S/u.test(text) ? [{ type: 'input_text', text }] : []),
        ...attachments.map((attachment) => ({
          type: 'input_image',
          image_url: `data:${attachment.mediaType};base64,${images(attachment)}`,
          detail: 'auto',
        })),
      ]
    : text

export const messageInput = (
  message: ModelMessage,
  model: string,
  images: RequestImages,
): ReadonlyArray<Schema.Json> => {
  switch (message._tag) {
    case 'UserMessage':
      return [{ role: 'user', content: inputContent(message.text, message.attachments, images) }]
    case 'RunNote':
      return [{ role: 'user', content: message.text }]
    case 'ModelResponse':
      return message.items.flatMap((item) => responseInput(item, model))
    case 'ToolResult':
      return [
        {
          type: message.format === 'freeform' ? 'custom_tool_call_output' : 'function_call_output',
          call_id: message.toolCallId,
          output: inputContent(outcomeText(message.outcome), message.attachments, images),
        },
      ]
  }
}

const appendMessages = (
  items: Array<Schema.Json>,
  messages: ModelRequest['messages'],
  model: string,
  images: RequestImages,
) => {
  for (const message of messages) {
    for (const item of messageInput(message, model, images)) {
      items.push(item)
    }
  }
}

type PreparedInput = {
  readonly model: string
  readonly items: ReadonlyArray<Schema.Json>
}

const prepared = new WeakMap<ModelRequest['messages'], PreparedInput>()

const earlierInput = (prefix: ModelRequest['messages'], model: string, images: RequestImages) => {
  const cached = prepared.get(prefix)

  if (cached?.model === model) {
    return cached.items
  }

  const items: Array<Schema.Json> = []

  appendMessages(items, prefix, model, images)

  if (!hasRequestImages(prefix)) {
    prepared.set(prefix, { model, items })
  }

  return items
}

export const developerInput = (systemPrompt: string): Schema.Json => ({
  role: 'developer',
  content: systemPrompt,
})

const requestInput = (
  messages: ModelRequest['messages'],
  model: string,
  images: RequestImages,
  systemPrompt: string,
) => {
  const batches = requestMessageBatches(messages)
  const input: Array<Schema.Json> = [developerInput(systemPrompt)]

  if (batches) {
    for (const item of earlierInput(batches.earlier, model, images)) {
      input.push(item)
    }
  }

  appendMessages(input, batches?.recent ?? messages, model, images)

  return input
}

const serviceTiers: Record<Speed, 'priority' | 'ultrafast' | undefined> = {
  standard: undefined,
  fast: 'priority',
  ultrafast: 'ultrafast',
}

export const toolInput = ({
  name,
  description,
  inputSchema,
  format,
}: ModelRequest['tools'][number]) =>
  format !== undefined
    ? { type: 'custom', name, description, format }
    : { type: 'function', name, description, parameters: inputSchema, strict: false }

export const requestSections = ({ threadId, model, thinking, speed }: ModelRequest) => {
  const key = new Bun.CryptoHasher('sha256').update(threadId).digest('hex')

  return {
    key,
    beforeInput: {
      model,
      service_tier: serviceTiers[speed],
      stream: true,
      store: false,
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: key,
    },
    afterTools: {
      tool_choice: 'auto',
      parallel_tool_calls: true,
      text: { verbosity: 'low' },
      reasoning: { effort: thinking === 'off' ? 'none' : thinking, summary: 'auto' },
    },
  }
}

export const responsesRequest = (request: ModelRequest, images: RequestImages) => {
  const { key, beforeInput, afterTools } = requestSections(request)
  const { messages, model, systemPrompt, tools } = request

  return {
    key,
    body: {
      ...beforeInput,
      input: requestInput(messages, model, images, systemPrompt),
      tools: tools.map(toolInput),
      ...afterTools,
    },
  }
}
