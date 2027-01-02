import type { InputId } from '@harness/contracts/ids'
import { isImageAttachment } from '@harness/contracts/input-attachment'
import type { ImageAttachment, InputAttachment } from '@harness/contracts/input-attachment'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'

import { appendContext, contextProjection } from './context-prefix.ts'
import { jsonText } from './event-text.ts'
import { fileNotes } from './file-notes.ts'
import { operationalState } from './history-lineage.ts'
import { appendNotes, withMentionNotes } from './mention-notes.ts'
import { isDocument, selectDocuments } from './request-documents.ts'
import type { HistoryEntry, ModelContext, ModelMessage } from './thread-projections.ts'

export type ModelImageInput =
  | { readonly imageInput: false }
  | {
      readonly imageInput: true
      readonly imageRequestByteLimit: number
      readonly documentPageLimit?: number
    }

const isInline = (attachment: InputAttachment) =>
  isImageAttachment(attachment) || isDocument(attachment)

export const projectAttachmentWithholdings = (events: ReadonlyArray<ThreadEvent>) => {
  const pending = new Map<InputId, ReadonlyArray<InputAttachment>>()

  const accepted: Array<{
    readonly sequence: number
    readonly attachments: ReadonlyArray<InputAttachment>
  }> = []

  const cellImages: Array<string> = []
  const withheld = new Map<number, ReadonlyArray<string>>()

  for (const event of events) {
    if (event._tag === 'InputQueued' && event.attachments.some(isInline)) {
      pending.set(event.inputId, event.attachments)
    }

    if (event._tag === 'InputAccepted') {
      const attachments = pending.get(event.inputId)

      if (attachments) {
        accepted.push({ sequence: event.sequence, attachments })

        pending.delete(event.inputId)
      }
    }

    if (event._tag === 'ToolCallFinished' && event.cellDelivery?.images) {
      cellImages.push(...event.cellDelivery.images.map(({ name }) => name))
    }

    if (event._tag === 'AttachmentsWithheld') {
      const last = accepted.findLastIndex(({ sequence }) => sequence <= event.through)
      const skipped = accepted.splice(0, last + 1)

      const names = skipped
        .flatMap(({ attachments }) =>
          attachments.filter(event.documents ? isInline : isImageAttachment),
        )
        .map(({ name }) => name)
        .concat(cellImages.splice(0))

      withheld.set(event.sequence, [...new Set(names)])
    }
  }

  return withheld
}

type Withheld = { readonly input: number; readonly cell: number }

export const withheldThrough = (events: ReadonlyArray<ThreadEvent>): Withheld =>
  operationalState(events)?.withheld ??
  events.reduce<Withheld>(
    (through, event) =>
      event._tag === 'AttachmentsWithheld'
        ? { input: Math.max(through.input, event.through), cell: event.sequence }
        : through,
    { input: 0, cell: 0 },
  )

export const messageImages = (message: ModelMessage): ReadonlyArray<InputAttachment> =>
  'attachments' in message ? (message.attachments ?? []) : []

const withOmissions = (outcome: ToolOutcome, notes: ReadonlyArray<string>): ToolOutcome => {
  if (outcome._tag === 'Completed') {
    return { ...outcome, content: appendNotes(jsonText(outcome.content), notes) }
  }

  return outcome._tag === 'Failed'
    ? { ...outcome, message: appendNotes(outcome.message, notes) }
    : outcome
}

const deliveries = (context: ModelContext, through: Withheld) => {
  const groups: Array<{ sequence: number; message: ModelMessage; withheld: boolean }> = []

  for (const entry of [...context.held, ...context.tail]) {
    if (entry._tag === 'Message') {
      if (messageImages(entry.message).length) {
        groups.push({
          sequence: entry.sequence,
          message: entry.message,
          withheld: entry.sequence <= through.input,
        })
      }

      continue
    }

    for (const message of entry.results) {
      if (message.attachments?.length) {
        const sequence = message.deliveredAt ?? entry.sequence

        groups.push({ sequence, message, withheld: sequence <= through.cell })
      }
    }
  }

  return groups.reverse().sort((a, b) => b.sequence - a.sequence)
}

const projectMessage = (entry: HistoryEntry): HistoryEntry => {
  if (entry._tag !== 'Message' || entry.message._tag !== 'UserMessage') {
    return entry
  }

  const { message } = entry

  const files = fileNotes(message.attachments)

  if (!files.length && !message.mentions.length && !message.text.includes('[[')) {
    return entry
  }

  const text = appendNotes(withMentionNotes(message.text, message.mentions), files)

  return text === message.text
    ? entry
    : {
        ...entry,
        message: { ...message, text, attachments: message.attachments.filter(isInline) },
      }
}

const projectNotes = contextProjection(
  (context): ModelContext => ({
    ...context,
    held: context.held.map(projectMessage),
    tail: context.tail.map(projectMessage),
  }),
  appendContext,
)

const hasImages = (entry: HistoryEntry) =>
  entry._tag === 'Message'
    ? messageImages(entry.message).some(isInline)
    : entry.results.some((result) => result.attachments?.length)

const includesImages = contextProjection(
  ({ held, tail }) => held.some(hasImages) || tail.some(hasImages),
  (earlier, recent) => earlier || recent,
)

const documentBudget = (model: ModelImageInput) =>
  model.imageInput && model.documentPageLimit !== undefined
    ? { pages: model.documentPageLimit, bytes: model.imageRequestByteLimit }
    : undefined

export const projectRequestInput = (
  context: ModelContext,
  model: ModelImageInput,
  through: Withheld = { input: 0, cell: 0 },
): ModelContext => {
  const annotated = projectNotes(context)

  if (!includesImages(context)) {
    return annotated
  }

  let remaining = model.imageInput ? model.imageRequestByteLimit : 0
  let used = 0

  const select = (images: ReadonlyArray<ImageAttachment>, withheld: boolean) => {
    const omitted: Array<string> = []

    const attachments = images.toReversed().filter(({ name, size }) => {
      if (model.imageInput && !withheld && size <= remaining) {
        remaining -= size

        used += size

        return true
      }

      const reason = !model.imageInput
        ? 'model does not accept images'
        : withheld
          ? 'provider rejected images'
          : 'request image budget reached'

      if (!withheld) {
        remaining = 0
      }

      omitted.push(`[Image not sent: ${JSON.stringify(name)} (${reason}).]`)

      return false
    })

    return { attachments: attachments.reverse(), omitted: omitted.reverse() }
  }

  const images = new Map<ModelMessage, ReturnType<typeof select>>()

  const delivered = deliveries(annotated, through)

  for (const { message, withheld } of delivered) {
    images.set(message, select(messageImages(message).filter(isImageAttachment), withheld))
  }

  const documents = selectDocuments(
    delivered.flatMap(({ message, withheld }) =>
      withheld ? [] : messageImages(message).filter(isDocument).toReversed(),
    ),
    documentBudget(model),
    used,
  )

  const project = (entry: HistoryEntry): HistoryEntry => {
    if (entry._tag === 'Response') {
      if (!entry.results.some((result) => images.has(result))) {
        return entry
      }

      const results = entry.results.map((result) => {
        const selection = images.get(result)
        const { deliveredAt: _sequence, ...projected } = result

        return selection?.omitted.length
          ? {
              ...projected,
              attachments: selection.attachments,
              outcome: withOmissions(result.outcome, selection.omitted),
            }
          : projected
      })

      return { ...entry, results }
    }

    const { message } = entry

    const selection = images.get(message)

    if (message._tag !== 'UserMessage' || !selection) {
      return entry
    }

    const { omitted } = selection
    const sent = new Set<InputAttachment>([...selection.attachments, ...documents])
    const attachments = message.attachments.filter((attachment) => sent.has(attachment))

    return {
      ...entry,
      message: { ...message, attachments, text: appendNotes(message.text, omitted) },
    }
  }

  const tail = annotated.tail.map(project)
  const held = annotated.held.map(project)

  return { ...context, held, tail }
}
