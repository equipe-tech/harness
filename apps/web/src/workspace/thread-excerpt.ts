import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { assistantMarkdown } from './assistant-markdown.ts'
import { blockText } from './markdown-text.ts'
import { latestExchange } from './turns.ts'

export const ThreadExcerpt = Schema.Struct({
  prompt: Schema.NullOr(Schema.String),
  answer: Schema.NullOr(Schema.String),
  question: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
})

export type ThreadExcerpt = typeof ThreadExcerpt.Type

const parsedLength = 2000

const shownLength = 280

const answerText = (reply: string | null) => {
  if (reply === null) {
    return null
  }

  const { document, restore } = assistantMarkdown(reply.slice(0, parsedLength))

  return restore(blockText(document.blocks)).slice(0, shownLength) || null
}

export const threadExcerpt = (detail: ThreadDetail): ThreadExcerpt => {
  const { prompt, reply } = latestExchange(detail.timeline)

  return {
    prompt,
    answer: answerText(reply),
    question: detail.pendingQuestion?.questions[0]?.question ?? null,
    branch: detail.branch ?? null,
  }
}
