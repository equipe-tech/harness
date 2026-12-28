import { Function } from 'effect'

import { contextProjection } from './context-prefix.ts'
import { messageImages } from './request-attachments.ts'
import { contextMessages } from './thread-projections.ts'
import type { ModelMessage } from './thread-projections.ts'

const inlineImageTokens = 1600

const messageCharacters = Function.memoize(
  (message: ModelMessage): number =>
    JSON.stringify(
      message._tag === 'UserMessage'
        ? { _tag: message._tag, text: message.text }
        : message._tag === 'ToolResult' && message.attachments
          ? { ...message, attachments: undefined }
          : message,
    ).length,
)

const arrayBrackets = '[]'.length

export const requestSize = (messages: ReadonlyArray<ModelMessage>) => {
  let images = 0
  let characters = arrayBrackets

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]

    if (message === undefined) {
      continue
    }

    if (index > 0) {
      characters += 1
    }

    images += messageImages(message).length

    characters += messageCharacters(message)
  }

  return { characters, imageTokens: images * inlineImageTokens }
}

export type RequestSize = ReturnType<typeof requestSize>

export const combinedSize = (earlier: RequestSize, recent: RequestSize) => {
  if (earlier.characters === arrayBrackets) {
    return recent
  }

  if (recent.characters === arrayBrackets) {
    return earlier
  }

  return {
    characters: earlier.characters + recent.characters - arrayBrackets + 1,
    imageTokens: earlier.imageTokens + recent.imageTokens,
  }
}

export const contextSize = contextProjection(
  (context) => requestSize(contextMessages(context)),
  combinedSize,
)
