import { Schema } from 'effect'

import { ThreadId } from './ids.ts'

export const citationTextLimit = 8000

export const citationCommentLimit = 8000

export const citationContextLength = 32

export const citationCountLimit = 10

const context = Schema.String.check(Schema.isMaxLength(citationContextLength))

export const AssistantCitation = Schema.Struct({
  thread: ThreadId,
  reply: Schema.Natural,
  text: Schema.NonEmptyString.check(Schema.isMaxLength(citationTextLimit)),
  comment: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(citationCommentLimit))),
  start: Schema.Natural,
  end: Schema.Natural,
  prefix: context,
  suffix: context,
}).check(Schema.makeFilter(({ start, end, text }) => end > start && /\S/u.test(text)))

export type AssistantCitation = typeof AssistantCitation.Type

export const splitsPair = (text: string, offset: number) =>
  offset > 0 && (text.codePointAt(offset - 1) ?? 0) > 0xff_ff

const labelLength = 64

export const citationLabel = ({ comment, text }: AssistantCitation) => {
  const preview = (comment?.trim() || text.trim()).replaceAll(/\s+/gu, ' ')

  return preview.length <= labelLength
    ? preview
    : `${preview.slice(0, splitsPair(preview, labelLength) ? labelLength - 1 : labelLength)}…`
}

export const isCitationLabel = (label: string) =>
  label.length <= labelLength + 1 && /\S/u.test(label) && !/[\n\r\u2028\u2029]/u.test(label)

export const withCitationComment = (
  { comment: _previous, ...source }: AssistantCitation,
  comment: string,
): AssistantCitation => {
  const trimmed = comment.trim()

  return trimmed === '' ? source : { ...source, comment: trimmed }
}

export const citationPlainText = ({ text, comment }: AssistantCitation) =>
  comment === undefined ? text : `${text}\nComment: ${comment}`
