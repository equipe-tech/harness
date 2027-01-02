import { findPhrase, wordsTogether } from './message-phrase.ts'
import { messageTokens } from './message-query.ts'
import {
  accentedWordPattern,
  foldInPlace,
  insideHexIds,
  isDecomposed,
  isWordCharacter,
  kanaVoicingMark,
  skipAccents,
  startsWordAt,
  stripAccents,
  wordEnds,
  wordHits,
} from './message-words.ts'
import type { SearchRange } from './message-words.ts'

const wordStartLength = 4

const separateRanges = (ranges: ReadonlyArray<SearchRange>) => {
  const kept: Array<SearchRange> = []

  for (const range of ranges.toSorted(
    (left, right) => left.start - right.start || right.end - left.end,
  )) {
    if (range.start >= (kept.at(-1)?.end ?? 0)) {
      kept.push(range)
    }
  }

  return kept
}

const mergedRanges = (ranges: ReadonlyArray<SearchRange>) => {
  const merged: Array<SearchRange> = []

  for (const range of ranges.toSorted((left, right) => left.start - right.start)) {
    const last = merged.at(-1)

    if (last && range.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, range.end) }
    } else {
      merged.push(range)
    }
  }

  return merged
}

const phraseRanges = (text: string, words: ReadonlyArray<string>) => {
  const folded = words.map(foldInPlace)
  const searched = foldInPlace(text)
  const voiced = kanaVoicingMark.test(text)
  const ranges: Array<SearchRange> = []

  for (const spelling of [folded, folded.map(stripAccents)]) {
    const phrase = wordsTogether(spelling, true, voiced)

    for (
      let found = phrase && findPhrase(text, searched, phrase);
      phrase && found;
      found = findPhrase(text, searched, phrase, found.end)
    ) {
      ranges.push(found)
    }
  }

  return separateRanges(ranges)
}

const highlightedWords = (long: ReadonlyArray<string>) => {
  const words = new Map<string, boolean>()

  for (const token of long) {
    const short = Array.from(token).length < wordStartLength
    const word = foldInPlace(token)

    for (const spelling of [word, stripAccents(word)]) {
      if (spelling.length > 0) {
        words.set(spelling, short && (words.get(spelling) ?? true))
      }
    }
  }

  return words
}

export const messageHighlights = (text: string, query: string): ReadonlyArray<SearchRange> => {
  const { long, words, exact } = messageTokens(query)

  if (exact && words.length > 1) {
    return phraseRanges(text, words)
  }

  const searched = foldInPlace(text)
  const voiced = kanaVoicingMark.test(text)
  const decomposed = isDecomposed(text)
  const insideHexId = insideHexIds(text)
  const endsWord = wordEnds(text)
  const ranges: Array<SearchRange> = []

  for (const [word, needsStart] of highlightedWords(long)) {
    const pattern = decomposed ? new RegExp(accentedWordPattern(word, voiced), 'gu') : word

    const counts = (start: number, end: number) =>
      (!(exact || needsStart) || startsWordAt(text, start)) && (!exact || endsWord(end))

    for (const hit of wordHits(searched, pattern)) {
      const end = isWordCharacter(text.charAt(hit.end - 1)) ? skipAccents(text, hit.end) : hit.end

      if (counts(hit.start, end) && !insideHexId(hit)) {
        ranges.push({ start: hit.start, end })
      }
    }
  }

  return exact ? separateRanges(ranges) : mergedRanges(ranges)
}

type TextPart = { readonly text: string; readonly highlighted: boolean }

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

const wholeGraphemes = (text: string, { start, end }: SearchRange): SearchRange => {
  const segments = graphemes.segment(text)
  const first = segments.containing(start)
  const last = segments.containing(end - 1)

  return { start: first?.index ?? start, end: last ? last.index + last.segment.length : end }
}

export const highlightedParts = (
  text: string,
  ranges: ReadonlyArray<SearchRange>,
): ReadonlyArray<TextPart> => {
  const parts: Array<TextPart> = []
  let cursor = 0

  const add = (through: number, highlighted: boolean) => {
    if (through > cursor) {
      parts.push({ text: text.slice(cursor, through), highlighted })

      cursor = through
    }
  }

  for (const range of ranges) {
    const { start, end } = wholeGraphemes(text, range)

    add(start, false)

    add(end, true)
  }

  add(text.length, false)

  return parts
}
