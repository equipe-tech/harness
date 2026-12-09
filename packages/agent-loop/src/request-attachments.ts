import type { ThreadEvent } from '@harness/contracts/thread-event'

import { withMentionNotes } from './mention-notes.ts'
import type { HistoryEntry, ModelContext } from './thread-projections.ts'

export type ModelImageInput =
  | { readonly imageInput: false }
  | { readonly imageInput: true; readonly imageRequestByteLimit: number }

export const withheldThrough = (events: ReadonlyArray<ThreadEvent>) =>
  events.reduce(
    (through, event) =>
      event._tag === 'AttachmentsWithheld' ? Math.max(through, event.through) : through,
    0,
  )

const projectRequestAttachments = (
  context: ModelContext,
  model: ModelImageInput,
  through: number,
): ModelContext => {
  let remaining = model.imageInput ? model.imageRequestByteLimit : 0

  const project = (entries: ReadonlyArray<HistoryEntry>) =>
    entries
      .toReversed()
      .map((entry) => {
        if (
          entry._tag !== 'Message' ||
          entry.message._tag !== 'UserMessage' ||
          !entry.message.attachments.length
        ) {
          return entry
        }

        const { message } = entry
        const omitted: Array<string> = []

        const attachments = message.attachments
          .toReversed()
          .filter(({ name, size }) => {
            if (model.imageInput && entry.sequence > through && size <= remaining) {
              remaining -= size

              return true
            }

            const reason = !model.imageInput
              ? 'model does not accept images'
              : entry.sequence <= through
                ? 'provider rejected images'
                : 'request image budget reached'

            if (model.imageInput && entry.sequence > through) {
              remaining = 0
            }

            omitted.push(`[Image not sent: ${JSON.stringify(name)} (${reason}).]`)

            return false
          })
          .reverse()

        return omitted.length
          ? {
              ...entry,
              message: {
                ...message,
                attachments,
                text: [message.text, ...omitted.reverse()]
                  .filter((part) => /\S/u.test(part))
                  .join('\n\n'),
              },
            }
          : entry
      })
      .reverse()

  const tail = project(context.tail)
  const held = project(context.held)

  return { ...context, held, tail }
}

const withNotes = (entry: HistoryEntry): HistoryEntry =>
  entry._tag === 'Message' && entry.message._tag === 'UserMessage'
    ? {
        ...entry,
        message: {
          ...entry.message,
          text: withMentionNotes(entry.message.text, entry.message.mentions),
        },
      }
    : entry

export const projectRequestInput = (
  context: ModelContext,
  model: ModelImageInput,
  through: number,
): ModelContext =>
  projectRequestAttachments(
    { ...context, held: context.held.map(withNotes), tail: context.tail.map(withNotes) },
    model,
    through,
  )
