import { isFileAttachment } from '@harness/contracts/input-attachment'
import type { FileAttachment, InputAttachment } from '@harness/contracts/input-attachment'

import type { ModelMessage } from './thread-projections.ts'

type SentDocument = FileAttachment & { readonly pages: number }

export const isDocument = (attachment: InputAttachment): attachment is SentDocument =>
  isFileAttachment(attachment) &&
  attachment.mediaType === 'application/pdf' &&
  attachment.pages !== undefined

export const hasDocuments = (messages: ReadonlyArray<ModelMessage>) =>
  messages.some((message) => message._tag === 'UserMessage' && message.attachments.some(isDocument))

export const withheldDocuments = (messages: ReadonlyArray<ModelMessage>) => ({
  ...(hasDocuments(messages) && { documents: true as const }),
})

export const selectDocuments = (
  newestFirst: ReadonlyArray<SentDocument>,
  limit: { readonly pages: number; readonly bytes: number } | undefined,
  usedBytes: number,
): ReadonlySet<SentDocument> => {
  const selected = new Set<SentDocument>()

  if (limit === undefined) {
    return selected
  }

  const left = { pages: limit.pages, bytes: limit.bytes - usedBytes }

  for (const document of newestFirst) {
    const { pages, size } = document

    if (pages > limit.pages || size > limit.bytes) {
      continue
    }

    if (pages > left.pages || size > left.bytes) {
      break
    }

    selected.add(document)

    left.pages -= pages

    left.bytes -= size
  }

  return selected
}
