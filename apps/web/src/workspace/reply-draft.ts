import { citationLabel } from '@harness/contracts/assistant-citation'
import type { SubmittedMention } from '@harness/contracts/mention'
import { RepliedResponse } from '@harness/contracts/replied-response'
import { threadInputLength } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { slicedChips } from './chip-text.ts'
import type { Chip, ChipText } from './chip-text.ts'

type Reply = RepliedResponse | null

type Written<T> = {
  readonly text: string
  readonly mentions?: ReadonlyArray<Chip<T>> | undefined
}

type Target = { readonly _tag: string }

export const sameReply = Schema.toEquivalence(Schema.NullOr(RepliedResponse))

export const withReply = (
  message: ChipText<SubmittedMention['target']>,
  reply: Reply,
): ChipText<SubmittedMention['target']> => {
  if (reply === null) {
    return message
  }

  const label = citationLabel(reply)
  const lead = message.text === '' ? label : `${label} `

  return {
    text: lead + message.text,
    mentions: [
      { start: 0, end: label.length, target: { _tag: 'Reply', response: reply } },
      ...message.mentions.map(({ start, end, target }) => ({
        start: start + lead.length,
        end: end + lead.length,
        target,
      })),
    ],
  }
}

export const withoutReply = <T extends Target>({
  text,
  mentions = [],
}: Written<T>): ChipText<T> => {
  const [first] = mentions

  if (first?.target._tag !== 'Reply') {
    return { text, mentions }
  }

  const start = text[first.end] === ' ' ? first.end + 1 : first.end

  return slicedChips({ text, mentions }, { start, end: text.length })
}

export const writtenText = (message: Written<Target>) => withoutReply(message).text

export const replyOf = (mentions: ReadonlyArray<SubmittedMention> = []): Reply => {
  const target = mentions[0]?.target

  return target?._tag === 'Reply' ? target.response : null
}

export const overflowsWithReply = (text: string, reply: Reply) =>
  reply !== null && text.length + citationLabel(reply).length + 1 > threadInputLength

type ReplyingDraft = { readonly message: Pick<Written<Target>, 'text'>; readonly reply: Reply }

export const replyNotice = ({ message, reply }: ReplyingDraft) =>
  overflowsWithReply(message.text, reply)
    ? 'The message is too long to send with this reply. Shorten it or cancel the reply.'
    : undefined
