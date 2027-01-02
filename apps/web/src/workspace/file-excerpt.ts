import { splitsPair } from '@harness/contracts/assistant-citation'
import {
  fileCitationCommentLimit,
  fileCitationTextLimit,
  withFileComment,
} from '@harness/contracts/source-citation'
import type { FileCitation } from '@harness/contracts/source-citation'

import { encodedSize, excerptByteLimit } from './request-size.ts'

type LineRange = { readonly startLine: number; readonly endLine: number }

const truncation = '\n… truncated …'

const truncated = (text: string, end: number) =>
  `${text.slice(0, splitsPair(text, end) ? end - 1 : end)}${truncation}`

const fits = (text: string) => encodedSize(text) <= excerptByteLimit

export const clampedExcerpt = (text: string, limit: number) => {
  if (text.length <= limit && fits(text)) {
    return text
  }

  let end = 0
  let beyond = Math.min(text.length, limit - truncation.length) + 1

  while (beyond - end > 1) {
    const middle = Math.floor((end + beyond) / 2)

    if (fits(truncated(text, middle))) {
      end = middle
    } else {
      beyond = middle
    }
  }

  return truncated(text, end)
}

const breaksBefore = (text: string, offset: number) => {
  let count = 0

  for (let at = text.indexOf('\n'); at >= 0 && at < offset; at = text.indexOf('\n', at + 1)) {
    count += 1
  }

  return count
}

export const selectedLines = (text: string, start: number, end: number): LineRange | null => {
  if (start >= end) {
    return null
  }

  const startLine = breaksBefore(text, start) + 1
  const lastLine = breaksBefore(text, end) + 1
  const endsAtLineStart = text[end - 1] === '\n'

  return {
    startLine,
    endLine: endsAtLineStart && lastLine > startLine ? lastLine - 1 : lastLine,
  }
}

const quotedLines = (text: string, { startLine, endLine }: LineRange) => {
  let start = 0

  for (let line = 1; line < startLine; line += 1) {
    const next = text.indexOf('\n', start)

    if (next < 0) {
      return undefined
    }

    start = next + 1
  }

  let end = start - 1

  for (let line = startLine; line <= endLine; line += 1) {
    const next = text.indexOf('\n', end + 1)

    if (next < 0) {
      return line === endLine ? text.slice(start) : undefined
    }

    end = next
  }

  return text.slice(start, end)
}

export const fileExcerpt = (
  path: string,
  text: string,
  range: LineRange,
  comment = '',
): FileCitation =>
  withFileComment(
    {
      path,
      ...range,
      text: clampedExcerpt(quotedLines(text, range) ?? '', fileCitationTextLimit),
    },
    clampedExcerpt(comment.trim(), fileCitationCommentLimit),
  )

export const holdsExcerpt = (text: string, citation: FileCitation) => {
  const quoted = quotedLines(text, citation)

  return quoted !== undefined && clampedExcerpt(quoted, fileCitationTextLimit) === citation.text
}
