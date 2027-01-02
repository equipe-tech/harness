import { citationContextLength, splitsPair } from '@harness/contracts/assistant-citation'
import type { AssistantCitation } from '@harness/contracts/assistant-citation'

export type CitationSelector = Pick<
  AssistantCitation,
  'text' | 'start' | 'end' | 'prefix' | 'suffix'
>

type Match = { readonly start: number; readonly end: number }

const normalized = (text: string) => text.replaceAll(/\s+/gu, ' ')

const isSpace = (character: string | undefined) => character !== undefined && /\s/u.test(character)

export const citationSelector = (
  text: string,
  rawStart: number,
  rawEnd: number,
): CitationSelector | null => {
  const quote = text.slice(rawStart, rawEnd)

  if (quote.trim() === '') {
    return null
  }

  const folded = normalized(text)
  const inSpace = rawStart > 0 && isSpace(text[rawStart - 1]) && isSpace(text[rawStart])
  const start = normalized(text.slice(0, rawStart)).length - (inSpace ? 1 : 0)
  const end = normalized(text.slice(0, rawEnd)).length
  const from = Math.max(0, start - citationContextLength)
  const to = Math.min(folded.length, end + citationContextLength)

  return {
    text: quote,
    start,
    end,
    prefix: folded.slice(splitsPair(folded, from) ? from + 1 : from, start),
    suffix: folded.slice(end, splitsPair(folded, to) ? to - 1 : to),
  }
}

export const findCitedText = (text: string, selector: CitationSelector): Match | null => {
  const folded = normalized(text)
  const quote = normalized(selector.text)

  if (quote.trim() === '') {
    return null
  }

  const prefix = normalized(selector.prefix)
  const suffix = normalized(selector.suffix)
  const matches: Array<Match> = []

  for (let at = folded.indexOf(quote); at !== -1; at = folded.indexOf(quote, at + 1)) {
    matches.push({ start: at, end: at + quote.length })
  }

  const placed = matches.filter(
    ({ start, end }) =>
      folded.slice(Math.max(0, start - prefix.length), start) === prefix &&
      folded.slice(end, end + suffix.length) === suffix,
  )

  const found = placed.length === 0 ? matches : placed

  return found.length === 1 ? (found[0] ?? null) : null
}

export const rawOffset = (text: string, foldedOffset: number) => {
  let offset = 0

  for (const match of text.matchAll(/\s+|\S+/gu)) {
    const [part] = match
    const space = isSpace(part[0])
    const length = space ? 1 : part.length

    if (foldedOffset <= offset + length) {
      const within = foldedOffset - offset

      return match.index + (space && within > 0 ? part.length : within)
    }

    offset += length
  }

  return text.length
}
