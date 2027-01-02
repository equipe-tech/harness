import type { InputAttachment } from '@harness/contracts/input-attachment'
import { Function } from 'effect'

import { contextProjection } from './context-prefix.ts'
import { messageImages } from './request-attachments.ts'
import { isDocument } from './request-documents.ts'
import { contextMessages } from './thread-projections.ts'
import type { ModelMessage } from './thread-projections.ts'

const inlineImageTokens = 1600
const documentPageTokens = 3000

const attachmentTokens = (attachment: InputAttachment) =>
  isDocument(attachment) ? attachment.pages * documentPageTokens : inlineImageTokens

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
  let imageTokens = 0
  let characters = arrayBrackets + Math.max(0, messages.length - 1)

  for (const message of messages) {
    for (const attachment of messageImages(message)) {
      imageTokens += attachmentTokens(attachment)
    }

    characters += messageCharacters(message)
  }

  return { characters, imageTokens }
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
