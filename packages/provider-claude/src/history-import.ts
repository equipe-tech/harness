import { toolResult } from '@harness/agent-loop/event-text'
import type { RequestImages } from '@harness/agent-loop/model-provider'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import type { ToolCallId } from '@harness/contracts/ids'
import { isImageAttachment } from '@harness/contracts/input-attachment'

import { withAccountReminder } from './account-reminder.ts'
import type { AccountReminder } from './account-reminder.ts'
import type {
  AssistantBlock,
  CacheControl,
  PromptCacheTtl,
  Text,
  UserBlock,
  UserContent,
} from './cli-protocol.ts'
import { documentBlocks } from './document-input.ts'
import { replayToolName } from './mcp-inband.ts'
import type { ToolAliases } from './mcp-inband.ts'
import type { ToolResult, UserMessage } from './session-plan.ts'

type ReplayFrame =
  | { readonly _tag: 'User'; readonly content: Array<UserBlock> }
  | { readonly _tag: 'Assistant'; readonly content: ReadonlyArray<AssistantBlock> }

export const textBlock = (text: string): Text => ({ type: 'text', text })

const hasText = (message: UserMessage) =>
  message.attachments.length === 0 || /\S/u.test(message.text)

const attachmentBlocks = (
  message: UserMessage | ToolResult,
  images: RequestImages,
): ReadonlyArray<UserContent> =>
  (message.attachments ?? []).flatMap((attachment): ReadonlyArray<UserContent> =>
    isImageAttachment(attachment)
      ? [
          {
            type: 'image',
            source: { type: 'base64', media_type: attachment.mediaType, data: images(attachment) },
          },
        ]
      : documentBlocks(images(attachment)),
  )

export const userBlocks = (message: UserMessage, images: RequestImages) => [
  ...(hasText(message) ? [textBlock(message.text)] : []),
  ...attachmentBlocks(message, images),
]

const resultBlock = (
  message: ToolResult,
  tool_use_id: string,
  images: RequestImages,
): UserBlock => {
  const { text, isError } = toolResult(message.outcome)
  const blocks = attachmentBlocks(message, images)

  const content =
    blocks.length || (text && !isError) ? [...(text ? [textBlock(text)] : []), ...blocks] : text

  return { type: 'tool_result', tool_use_id, content, ...(isError && { is_error: true }) }
}

const isNonThinkingContent = (block: UserBlock | AssistantBlock) =>
  block.type !== 'thinking' && (block.type !== 'text' || block.text.trim() !== '')

const markLastBlock = <Block extends UserBlock | AssistantBlock>(
  content: ReadonlyArray<Block>,
  marker: CacheControl,
): Array<Block> => {
  const position = content.findLastIndex(isNonThinkingContent)

  return content.map((block, index) =>
    index === position ? { ...block, cache_control: marker } : block,
  )
}

const withCacheMarker = (
  frames: ReadonlyArray<ReplayFrame>,
  ttl: PromptCacheTtl,
): ReadonlyArray<ReplayFrame> => {
  const position = frames.findLastIndex((frame) => frame.content.some(isNonThinkingContent))
  const marker: CacheControl = { type: 'ephemeral', ttl }

  return frames.map((frame, index) => {
    if (index !== position) {
      return frame
    }

    return frame._tag === 'User'
      ? { _tag: 'User', content: markLastBlock(frame.content, marker) }
      : { _tag: 'Assistant', content: markLastBlock(frame.content, marker) }
  })
}

const formatItem = (item: ResponseItem): string => {
  switch (item._tag) {
    case 'AssistantText':
      return item.text
    case 'Reasoning':
      return `REASONING: ${item.text}`
    case 'ToolCall':
      return `TOOL CALL ${item.name} (${item.toolCallId}): ${JSON.stringify(item.arguments)}`
  }
}

const formatMessage = (message: ModelMessage): string => {
  switch (message._tag) {
    case 'UserMessage':
      return `USER: ${message.text}`
    case 'RunNote':
      return `RUN NOTE: ${message.text}`
    case 'ToolResult':
      return [
        `TOOL RESULT (${message.toolCallId}, ${message.outcome._tag}): ${toolResult(message.outcome).text}`,
        ...(message.attachments ?? []).map(
          ({ name }) => `[Image not sent: ${JSON.stringify(name)} (unstructured tool history).]`,
        ),
      ].join('\n')
    case 'ModelResponse':
      return `ASSISTANT:\n${message.items.map(formatItem).join('\n')}`
  }
}

export const labeledHistory = (
  messages: ReadonlyArray<ModelMessage>,
  images: RequestImages,
): ReadonlyArray<UserBlock> =>
  messages.some((message) => message._tag === 'UserMessage' && message.attachments.length > 0)
    ? messages.flatMap((message) => [
        textBlock(formatMessage(message)),
        ...(message._tag === 'UserMessage' ? attachmentBlocks(message, images) : []),
      ])
    : [textBlock(messages.map(formatMessage).join('\n\n'))]

const validId = /^[a-zA-Z0-9_-]{1,64}$/

const toWireId = (id: ToolCallId) =>
  validId.test(id)
    ? id
    : `toolu_harness_${new Bun.CryptoHasher('sha256')
        .update(JSON.stringify([id, 0]))
        .digest('hex')
        .slice(0, 40)}`

export const hasDifferentSigner = (messages: ReadonlyArray<ModelMessage>, model: string) =>
  messages.some(
    (message) =>
      message._tag === 'ModelResponse' &&
      message.items.some(
        (item) => item._tag === 'Reasoning' && item.signature && item.signature.model !== model,
      ),
  )

const thinkingBlock = (
  item: Extract<ResponseItem, { _tag: 'Reasoning' }>,
  model: string | undefined,
): ReadonlyArray<AssistantBlock> => {
  if (item.signature && item.signature.model === model) {
    return [{ type: 'thinking', thinking: item.text, signature: item.signature.value }]
  }

  return item.text ? [textBlock(item.text)] : []
}

const assistantBlocks = (
  items: ReadonlyArray<ResponseItem>,
  model: string | undefined,
  aliases: ToolAliases,
) => {
  const blocks: Array<AssistantBlock> = []

  for (const item of items) {
    switch (item._tag) {
      case 'AssistantText':
        if (item.text) {
          blocks.push(textBlock(item.text))
        }

        break
      case 'Reasoning':
        blocks.push(...thinkingBlock(item, model))

        break
      case 'ToolCall': {
        const { arguments: input, toolCallId } = item
        const name = replayToolName(aliases, item.name)

        if (!name || typeof input !== 'object' || input === null || Array.isArray(input)) {
          return undefined
        }

        blocks.push({ type: 'tool_use', id: toWireId(toolCallId), name, input })

        break
      }
    }
  }

  return blocks
}

export const structuredHistory = (
  messages: ReadonlyArray<ModelMessage>,
  model: string | undefined,
  aliases: ToolAliases,
  cacheTtl: PromptCacheTtl,
  images: RequestImages,
  reminder?: AccountReminder,
) => {
  const frames: Array<ReplayFrame> = []
  const unanswered = new Set<string>()

  const appendUser = (content: Array<UserBlock>, previousMessage?: ModelMessage) => {
    const last = frames.at(-1)

    if (previousMessage?._tag !== 'ModelResponse' && last?._tag === 'User') {
      last.content.push(...content)
    } else {
      frames.push({ _tag: 'User', content })
    }
  }

  const continueAfterAssistant = () => {
    if (frames.at(-1)?._tag === 'Assistant') {
      appendUser([textBlock('Continue.')])
    }
  }

  const launched = new Set<ReplayFrame>()

  const markLaunch = (length: number) => {
    const last = frames.at(-1)

    if (last && reminder?.launches.includes(length)) {
      launched.add(last)
    }
  }

  const withReminder = (frame: ReplayFrame): ReplayFrame =>
    reminder && frame._tag === 'User' && launched.has(frame)
      ? { _tag: 'User', content: withAccountReminder(frame.content, reminder.email) }
      : frame

  const appendAssistant = (items: ReadonlyArray<ResponseItem>, index: number) => {
    const hasVisibleOutput = items.some(
      (item) =>
        item._tag === 'ToolCall' || (item._tag === 'AssistantText' && item.text.trim() !== ''),
    )

    if (!hasVisibleOutput) {
      markLaunch(index)

      return true
    }

    const content = assistantBlocks(items, model, aliases)

    if (!content || !frames.length || unanswered.size) {
      return false
    }

    continueAfterAssistant()

    markLaunch(index)

    frames.push({ _tag: 'Assistant', content })

    for (const block of content) {
      if (block.type === 'tool_use') {
        unanswered.add(block.id)
      }
    }

    return true
  }

  const append = (message: ModelMessage, index: number) => {
    switch (message._tag) {
      case 'ModelResponse':
        return appendAssistant(message.items, index)
      case 'ToolResult': {
        const tool_use_id = toWireId(message.toolCallId)

        if (!unanswered.delete(tool_use_id)) {
          return false
        }

        appendUser([resultBlock(message, tool_use_id, images)])

        return true
      }
      default:
        if (unanswered.size) {
          return false
        }

        appendUser(
          message._tag === 'RunNote'
            ? [textBlock(formatMessage(message))]
            : userBlocks(message, images),
          messages[index - 1],
        )

        return true
    }
  }

  if (!messages.every(append) || unanswered.size > 0) {
    return undefined
  }

  continueAfterAssistant()

  const last = frames.pop()

  return last?._tag === 'User'
    ? { held: withCacheMarker(frames.map(withReminder), cacheTtl), last }
    : undefined
}
