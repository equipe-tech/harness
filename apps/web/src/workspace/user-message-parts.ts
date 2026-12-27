import type { Mention } from '@harness/contracts/mention'

import { mentionParts } from './components/MentionChip.ts'
import { messageLinkParts } from './message-links.ts'

type Range = { readonly start: number; readonly end: number }

const escapedTick = (text: string, index: number) => {
  let start = index

  while (start > 0 && text[start - 1] === '\\') {
    start -= 1
  }

  return (index - start) % 2
}

function* inlineCode(text: string, offset: number): Generator<Range> {
  const nextTickRun = new Map<number, number>()
  const spans: Array<Range> = []

  for (const match of [...text.matchAll(/`+/gu)].reverse()) {
    const width = match[0].length
    const escaped = escapedTick(text, match.index)
    const end = nextTickRun.get(width - escaped)

    if (end !== undefined) {
      spans.push({ start: offset + match.index + escaped, end })
    }

    nextTickRun.set(width, offset + match.index + width)
  }

  let cursor = offset

  for (const span of spans.reverse()) {
    if (span.start >= cursor) {
      yield span

      cursor = span.end
    }
  }
}

const endsParagraph = (marker: string | undefined, info: string) =>
  marker === undefined || !marker.startsWith('`') || !info.includes('`')

export function* userCodeRanges(text: string): Generator<Range> {
  const blockBoundary = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)|\r?\n[\t ]*\r?\n/gmu
  let fence: { marker: string; start: number } | undefined
  let offset = 0

  for (const match of text.matchAll(blockBoundary)) {
    const [, marker, info = ''] = match
    const end = match.index + match[0].length

    if (fence !== undefined) {
      if (marker?.startsWith(fence.marker) && info.trim() === '') {
        yield { start: fence.start, end }

        fence = undefined

        offset = end
      }
    } else if (endsParagraph(marker, info)) {
      yield* inlineCode(text.slice(offset, match.index), offset)

      if (marker !== undefined) {
        fence = { marker, start: match.index }
      }

      offset = end
    }
  }

  if (fence === undefined) {
    yield* inlineCode(text.slice(offset), offset)
  } else {
    yield { start: fence.start, end: text.length }
  }
}

export function* userMessageParts(text: string, mentions: ReadonlyArray<Mention>) {
  const ranges = userCodeRanges(text)
  let code = ranges.next()
  let offset = 0

  for (const part of mentionParts(text, mentions)) {
    if (typeof part !== 'string') {
      yield part

      offset = part.mention.end

      continue
    }

    const end = offset + part.length

    while (!code.done && code.value.start < end) {
      const range = code.value

      if (offset < range.start) {
        yield* messageLinkParts(text.slice(offset, range.start))
      }

      if (offset < range.end) {
        yield text.slice(Math.max(offset, range.start), Math.min(end, range.end))

        offset = Math.min(end, range.end)
      }

      if (range.end > end) {
        break
      }

      code = ranges.next()
    }

    if (offset < end) {
      yield* messageLinkParts(text.slice(offset, end))

      offset = end
    }
  }
}
