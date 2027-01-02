import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { applyEdit, slicedChips } from './chip-text.ts'
import type { MessageDraft } from './message-draft.ts'
import type { ThreadDraft } from './thread-draft.ts'
import { hasParent } from './thread-summary.ts'

const command = /^\/(?:btw|side)(?=\s|$)/iu

const separator = /^(?:(?:[^\S\n]*\n)+|[^\S\n]*)/u

const questionStart = (text: string, from = 0): number => {
  const typed = command.exec(text.slice(from))

  if (typed === null) {
    return from
  }

  const end = from + typed[0].length
  const rest = text.slice(end)
  const repeated = end + rest.length - rest.trimStart().length

  return command.test(text.slice(repeated))
    ? questionStart(text, repeated)
    : end + (separator.exec(rest)?.[0].length ?? 0)
}

export const asksBeside = (
  thread: ThreadDetail,
  { message, edit }: Pick<ThreadDraft, 'message' | 'edit'>,
) => edit === null && !hasParent(thread) && !thread.starting && command.test(message.text)

export const completedSideCommand = (name: string, question: MessageDraft): MessageDraft =>
  applyEdit(
    question,
    { start: 0, end: 0 },
    { text: `/${name}${/^\s/u.test(question.text) ? '' : ' '}`, mentions: [] },
  ).value

export const sideQuestion = (message: MessageDraft): MessageDraft =>
  slicedChips(message, { start: questionStart(message.text), end: message.text.length })
