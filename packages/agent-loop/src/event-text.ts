import type { InputAttachment } from '@harness/contracts/input-attachment'
import type { Mention } from '@harness/contracts/mention'
import { quotedText } from '@harness/contracts/quoted-text'
import type {
  CellDelivery,
  SummaryExcerpt,
  ThreadEvent,
  ThreadOrigin,
} from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Match } from 'effect'
import type { Schema } from 'effect'

import { citedInput } from './citation-block.ts'
import { appendNotes, mentionNotes } from './mention-notes.ts'
import { markedReply } from './reply-block.ts'
import type { PendingInput } from './thread-projections.ts'

const omission = '\n[excerpt omitted]\n'

const withoutSplitEdges = (text: string) =>
  text.replaceAll(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')

export const clipExcerpt = (text: string, limit: number) => {
  const normalized = withoutSplitEdges(text).toWellFormed().replaceAll(/\r\n?/g, '\n').trim()

  if (normalized.length <= limit) {
    return normalized
  }

  const room = Math.max(0, limit - omission.length)
  const head = Math.ceil(room * 0.6)
  const start = withoutSplitEdges(normalized.slice(0, head))
  const end = withoutSplitEdges(normalized.slice(normalized.length - (room - head)))

  return `${start}${omission}${end}`
}

type ReadInput = {
  readonly text: string
  readonly attachments: ReadonlyArray<InputAttachment>
  readonly mentions: ReadonlyArray<Mention>
}

const attachedText = (text: string, attachments: ReadonlyArray<InputAttachment>) =>
  attachments.length === 0
    ? text
    : `Attachments: ${attachments.map(({ name }) => JSON.stringify(name)).join(', ')}\n${text}`

const limitedCitations = ({ text, mentions }: ReadInput, limit: number) => {
  const cited = citedInput(text, mentions)
  const cost = cited.notes.reduce((total, note) => total + note.length + 2, 0)

  return cost + Math.min(text.length, Math.ceil(limit / 2)) <= limit
    ? cited
    : { text: markedReply(text, mentions), notes: [] }
}

export const inputText = (input: ReadInput, limit?: number) => {
  const { text, attachments, mentions } = input

  const cited = limit === undefined ? citedInput(text, mentions) : limitedCitations(input, limit)

  const body = attachedText(cited.text, attachments)
  const notes = [...cited.notes, ...mentionNotes(text, mentions)]

  if (limit === undefined) {
    return appendNotes(body, notes)
  }

  const reserve = Math.min(body.length, Math.ceil(limit / 2))
  let remaining = limit
  const kept: Array<string> = []

  for (const note of notes) {
    const cost = note.length + 2

    if (remaining - cost < reserve) {
      break
    }

    kept.push(note)

    remaining -= cost
  }

  return appendNotes(clipExcerpt(body, remaining), kept)
}

export const requestPreview = (item: SummaryExcerpt, limit: number, input?: PendingInput) => ({
  ...item,
  text: (input ? inputText(input, limit) : clipExcerpt(item.text, limit)).toWellFormed(),
})

export const jsonText = (value: Schema.Json) =>
  typeof value === 'string' ? value : JSON.stringify(value)

export const agentInputLabel = ({ kind, thread, request }: ThreadOrigin) =>
  `Agent ${kind.toLowerCase()} from thread ${JSON.stringify(thread)} (request ${JSON.stringify(request)}), not user input`

type ReadPost = Extract<ThreadEvent, { _tag: 'RoomPostsRead' }>['posts'][number]

export const roomPostLabel = ({ sequence, author }: ReadPost) =>
  `#${sequence} from ${author === null ? 'the user' : `thread ${quotedText(author)}`}`

export const roomPostLine = (post: ReadPost) => `${roomPostLabel(post)}: ${quotedText(post.text)}`

export const cellImageNames = (delivery: CellDelivery | undefined) =>
  delivery?.images?.map(({ name }) => `Image: ${JSON.stringify(name)}`) ?? []

export const outcomeStatus = Match.type<ToolOutcome>().pipe(
  Match.tagsExhaustive({
    Completed: () => 'completed',
    Failed: () => 'failed',
    Cancelled: () => 'cancelled',
    NotRunAfterRestart: () => 'not run after a restart',
    InterruptedByRestart: () => 'interrupted by a restart',
  }),
)

export const outcomeOutput = (outcome: ToolOutcome) => {
  if (outcome._tag === 'Completed') {
    return jsonText(outcome.content)
  }

  return outcome._tag === 'Failed' ? outcome.message : ''
}

export const toolResult = (outcome: ToolOutcome) => {
  switch (outcome._tag) {
    case 'Completed':
      return { text: jsonText(outcome.content), isError: false }
    case 'Failed':
      return { text: outcome.message, isError: true }
    case 'Cancelled':
      return { text: 'The tool call was cancelled.', isError: true }
    case 'NotRunAfterRestart':
      return { text: 'Restart stopped the tool before it ran.', isError: true }
    case 'InterruptedByRestart':
      return {
        text: 'Restart interrupted the tool. It may have partly run, and a command process may still be running.',
        isError: true,
      }
  }
}
