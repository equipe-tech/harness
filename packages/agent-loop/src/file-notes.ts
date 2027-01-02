import { isFileAttachment } from '@harness/contracts/input-attachment'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import { quotedText } from '@harness/contracts/quoted-text'

export const fileNotes = (attachments: ReadonlyArray<InputAttachment>) =>
  attachments.flatMap((attachment) => {
    if (!isFileAttachment(attachment)) {
      return []
    }

    const { name, mediaType, size, path } = attachment

    return [
      `[Attached file ${quotedText(name)} (${mediaType}, ${size} bytes) is saved at: ${quotedText(path)}]`,
    ]
  })
