import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Function, Schema } from 'effect'

import { assistantMarkdown } from './assistant-markdown.ts'
import { blockText } from './markdown-text.ts'
import { latestExchange } from './turns.ts'

export const ThreadWords = Schema.Struct({
  prompt: Schema.NullOr(Schema.String),
  answer: Schema.NullOr(Schema.String),
})

export type ThreadWords = typeof ThreadWords.Type

export const ThreadExcerpt = Schema.Struct({
  ...ThreadWords.fields,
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

const lastWords = Function.memoize((timeline: ThreadDetail['timeline']) => {
  const { prompt, reply } = latestExchange(timeline)

  return { prompt, answer: answerText(reply) }
})

export const threadExcerpt = (detail: ThreadDetail): ThreadExcerpt => ({
  ...lastWords(detail.timeline),
  question: detail.pendingQuestion?.questions[0]?.question ?? null,
  branch: detail.branch ?? null,
})
