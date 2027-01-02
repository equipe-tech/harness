import { Schema } from 'effect'

import { splitsPair } from './assistant-citation.ts'
import { TerminalId } from './user-terminal.ts'

export const fileCitationTextLimit = 32_000

export const fileCitationCommentLimit = 16_000

export const terminalCitationTextLimit = 64_000

const labelLimit = 200

const line = Schema.Int.check(Schema.isGreaterThan(0))

const lines = { startLine: line, endLine: line }

type Lines = { readonly startLine: number; readonly endLine: number }

const ordered = Schema.makeFilter(({ startLine, endLine }: Lines) => endLine >= startLine)

const oneLine = Schema.isPattern(/^[^\p{Cc}\u2028\u2029]*\S[^\p{Cc}\u2028\u2029]*$/u)

export const FileCitation = Schema.Struct({
  path: Schema.String.check(Schema.isMaxLength(4096), oneLine),
  ...lines,
  text: Schema.String.check(Schema.isMaxLength(fileCitationTextLimit)),
  comment: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(fileCitationCommentLimit))),
}).check(ordered)

export type FileCitation = typeof FileCitation.Type

export const TerminalCitation = Schema.Struct({
  terminal: TerminalId,
  name: Schema.String.check(Schema.isMaxLength(255), oneLine),
  ...lines,
  text: Schema.NonEmptyString.check(Schema.isMaxLength(terminalCitationTextLimit)),
}).check(ordered)

export type TerminalCitation = typeof TerminalCitation.Type

export const fileCitationRange = ({ startLine, endLine }: Lines) =>
  startLine === endLine ? `L${startLine}` : `L${startLine} to L${endLine}`

export const terminalCitationRange = ({ startLine, endLine }: Lines) =>
  startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`

const sourceLabel = (name: string, range: string) => {
  const flat = name.replaceAll(/\s+/gu, ' ').trim()
  const room = labelLimit - range.length - 1

  if (flat.length <= room) {
    return `${flat} ${range}`
  }

  const end = splitsPair(flat, room - 1) ? room - 2 : room - 1

  return `${flat.slice(0, end)}… ${range}`
}

export const fileCitationLabel = (citation: FileCitation) =>
  sourceLabel(citation.path.split(/[\\/]/u).at(-1) ?? citation.path, fileCitationRange(citation))

export const terminalCitationLabel = (citation: TerminalCitation) =>
  sourceLabel(citation.name, terminalCitationRange(citation))

export const isSourceLabel = (label: string) =>
  label.length <= labelLimit && /\S/u.test(label) && !/[\n\r\u2028\u2029]/u.test(label)

export const withFileComment = (
  { comment: _previous, ...source }: FileCitation,
  comment: string,
): FileCitation => {
  const trimmed = comment.trim()

  return trimmed === '' ? source : { ...source, comment: trimmed }
}

export const fileCitationPlainText = (citation: FileCitation) => {
  const { path, text, comment } = citation
  const quoted = `${path} ${fileCitationRange(citation)}\n${text}`

  return comment === undefined ? quoted : `${quoted}\nComment: ${comment}`
}

export const terminalCitationPlainText = (citation: TerminalCitation) =>
  `${terminalCitationLabel(citation)}\n${citation.text}`
