import type { ToolCallId } from '@harness/contracts/ids'
import { Function, Option } from 'effect'

import type { Messages } from './message-batches.ts'
import { modelContext } from './model-context.ts'
import type { InheritedCompaction } from './operational-state.ts'
import type { InheritedHistory } from './parent-threads.ts'
import { messageImages, projectRequestInput, withheldThrough } from './request-attachments.ts'
import type { ModelImageInput } from './request-attachments.ts'
import { isDocument } from './request-documents.ts'
import { requestSize } from './request-size.ts'
import { openedThreadNote } from './side-chat-role.ts'
import { contextMessages } from './thread-projections.ts'
import type {
  HistoryEntry,
  ModelContext,
  ModelMessage,
  ResponseItem,
} from './thread-projections.ts'

export type InheritedCut = Pick<InheritedCompaction, 'firstKept' | 'summary'>

type ToolResult = Extract<ModelMessage, { _tag: 'ToolResult' }>

const temporaryResult = ({
  toolCallId,
  format,
}: Extract<ResponseItem, { _tag: 'ToolCall' }>): ToolResult => ({
  _tag: 'ToolResult',
  toolCallId,
  outcome: {
    _tag: 'Completed',
    content: 'This tool call was still running when the side chat opened. It has no result here.',
  },
  ...(format && { format }),
})

const withTemporaryResults = (entry: HistoryEntry): HistoryEntry => {
  if (entry._tag === 'Message') {
    return entry
  }

  const calls = entry.response.items.filter((item) => item._tag === 'ToolCall')

  if (calls.length === entry.results.length) {
    return entry
  }

  const known = new Map<ToolCallId, ToolResult>(
    entry.results.map((result) => [result.toolCallId, result]),
  )

  return {
    ...entry,
    results: calls.map((call) => known.get(call.toolCallId) ?? temporaryResult(call)),
  }
}

const parentContext = Function.memoize((history: InheritedHistory): ModelContext => {
  const context = modelContext(history.events)

  return {
    ...context,
    held: context.held.map(withTemporaryResults),
    tail: context.tail.map(withTemporaryResults),
  }
})

export const inheritedContext = (
  history: InheritedHistory | undefined,
  cut: InheritedCut | undefined,
): ModelContext => {
  if (!cut) {
    return history ? parentContext(history) : { summary: Option.none(), held: [], tail: [] }
  }

  return {
    summary: Option.some(cut.summary),
    held: [],
    tail: history
      ? parentContext(history).tail.filter(({ sequence }) => sequence >= cut.firstKept)
      : [],
  }
}

type SentAttachments = { readonly bytes: number; readonly pages: number }

export const sentAttachments = (messages: Messages): SentAttachments => {
  let bytes = 0
  let pages = 0

  for (const message of messages) {
    for (const attachment of messageImages(message)) {
      bytes += attachment.size

      pages += isDocument(attachment) ? attachment.pages : 0
    }
  }

  return { bytes, pages }
}

const remainingImages = (model: ModelImageInput, used: SentAttachments): ModelImageInput =>
  model.imageInput
    ? {
        ...model,
        imageRequestByteLimit: Math.max(0, model.imageRequestByteLimit - used.bytes),
        ...(model.documentPageLimit !== undefined && {
          documentPageLimit: Math.max(0, model.documentPageLimit - used.pages),
        }),
      }
    : model

const allWithheld = { input: Number.POSITIVE_INFINITY, cell: Number.POSITIVE_INFINITY }

const projectInherited = (
  history: InheritedHistory | undefined,
  cut: InheritedCut | undefined,
  model: ModelImageInput,
  withholdImages: boolean,
): Messages => {
  const through = withholdImages ? allWithheld : withheldThrough(history?.events ?? [])

  const messages = contextMessages(
    projectRequestInput(inheritedContext(history, cut), model, through),
  )

  if (cut || !history) {
    return messages
  }

  const { events, earlier, link, summarized } = history

  if (!link) {
    return messages
  }

  const before = projectInherited(
    earlier,
    summarized,
    remainingImages(model, sentAttachments(messages)),
    withholdImages || withheldThrough(events).cell > 0,
  )

  return [...before, { _tag: 'RunNote', text: openedThreadNote(link) }, ...messages]
}

const guidesRecall = (
  history: InheritedHistory | undefined,
  cut: InheritedCut | undefined,
): boolean => {
  if (cut || !history) {
    return cut !== undefined
  }

  const { summary, omitRecallGuidance } = parentContext(history)

  return (
    !omitRecallGuidance &&
    (Option.isSome(summary) || guidesRecall(history.earlier, history.summarized))
  )
}

type ViewSource = {
  readonly history: InheritedHistory | undefined
  readonly cut: InheritedCut | undefined
  readonly used: SentAttachments
  readonly withholdImages: boolean
}

type HeldSource = Omit<ViewSource, 'history'> & {
  readonly history: WeakRef<InheritedHistory> | undefined
}

const sameSource = (left: HeldSource, right: ViewSource) =>
  left.history?.deref() === right.history &&
  left.cut === right.cut &&
  left.used.bytes === right.used.bytes &&
  left.used.pages === right.used.pages &&
  left.withholdImages === right.withholdImages

type InheritedView = {
  readonly messages: Messages
  readonly size: ReturnType<typeof requestSize>
  readonly guided: boolean
}

type Projection = Pick<InheritedView, 'messages' | 'guided'> & {
  readonly source: HeldSource
  noted?: { readonly note: string; readonly view: InheritedView }
}

const withNote = ({ messages: inherited, guided }: Projection, note: string): InheritedView => {
  const messages: Messages = [...inherited, { _tag: 'RunNote', text: note }]

  return { messages, size: requestSize(messages), guided }
}

export const inheritedViews = (model: ModelImageInput) => {
  const project = (source: ViewSource): Projection => {
    const { history, cut, used, withholdImages } = source

    const messages = projectInherited(history, cut, remainingImages(model, used), withholdImages)

    return {
      source: { ...source, history: history && new WeakRef(history) },
      messages,
      guided: guidesRecall(history, cut),
    }
  }

  let last: Projection | undefined

  return (source: ViewSource, note: string) => {
    const current = last && sameSource(last.source, source) ? last : project(source)

    const noted =
      current.noted?.note === note ? current.noted : { note, view: withNote(current, note) }

    current.noted = noted

    last = current

    return noted.view
  }
}
