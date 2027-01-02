import { isFileAttachment, isImageAttachment } from '@harness/contracts/input-attachment'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import { quotedText } from '@harness/contracts/quoted-text'
import type { ThreadOutput, TimelineEntry } from '@harness/contracts/workspace-rpc'

const withFilesNamed = (text: string, attachments: ReadonlyArray<InputAttachment>) => ({
  text: [
    text,
    ...attachments.flatMap((attachment) =>
      isFileAttachment(attachment) ? [`[Attached file ${quotedText(attachment.name)}]`] : [],
    ),
  ]
    .filter((part) => part !== '')
    .join('\n\n'),
  attachments: attachments.filter(isImageAttachment),
})

export const entryWithoutFiles = (entry: TimelineEntry): TimelineEntry =>
  entry._tag === 'Message' && entry.attachments?.some(isFileAttachment)
    ? { ...entry, ...withFilesNamed(entry.text, entry.attachments) }
    : entry

export const outputWithoutFiles = (output: ThreadOutput): ThreadOutput =>
  output._tag === 'EventAppended' &&
  output.event._tag === 'InputQueued' &&
  output.event.attachments.some(isFileAttachment)
    ? {
        ...output,
        event: { ...output.event, ...withFilesNamed(output.event.text, output.event.attachments) },
      }
    : output
