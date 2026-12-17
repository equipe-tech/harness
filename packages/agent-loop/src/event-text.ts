import type { InputAttachment } from '@harness/contracts/input-attachment'
import type { Mention } from '@harness/contracts/mention'
import type { CellDelivery } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Match } from 'effect'
import type { Schema } from 'effect'

import { appendNotes, mentionNotes } from './mention-notes.ts'

const omission = '\n[excerpt omitted]\n'

export const clipExcerpt = (text: string, limit: number) => {
  const normalized = text.replaceAll(/\r\n?/g, '\n').trim()

  if (normalized.length <= limit) {
    return normalized
  }

  const room = Math.max(0, limit - omission.length)
  const head = Math.ceil(room * 0.6)

  return `${normalized.slice(0, head)}${omission}${normalized.slice(normalized.length - (room - head))}`
}

export const inputText = (
  {
    text,
    attachments,
    mentions,
  }: {
    readonly text: string
    readonly attachments: ReadonlyArray<InputAttachment>
    readonly mentions: ReadonlyArray<Mention>
  },
  limit?: number,
) => {
  const body =
    attachments.length === 0
      ? text
      : `Attachments: ${attachments.map(({ name }) => JSON.stringify(name)).join(', ')}\n${text}`

  return appendNotes(
    limit === undefined ? body : clipExcerpt(body, limit),
    mentionNotes(text, mentions),
  )
}

export const jsonText = (value: Schema.Json) =>
  typeof value === 'string' ? value : JSON.stringify(value)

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
