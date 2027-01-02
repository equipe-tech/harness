import { messageTokens } from './message-query.ts'
import {
  accentedWordPattern,
  combiningAccentSource,
  foldInPlace,
  hasNonAscii,
  nextCharacter,
  startsWordAt,
  stripAccents,
  wordEnds,
} from './message-words.ts'
import type { SearchRange } from './message-words.ts'

const phraseGap = 16
const wordAccents = 3

const accents = (most: string) =>
  String.raw`(?:(?<=[\p{L}\p{N}])${combiningAccentSource}{1,${most}})?`

const between = accents(String(wordAccents))
const withinParagraph = String.raw`(?=\s)[^\S\n]*(?:\n[^\S\n]*)?`
const noBlankLine = String.raw`(?![^\S\n]*\n[^\S\n]*\n)`
const marks = String.raw`[*_~\x60]*`
const noFence = String.raw`(?!\x60{3}|~{3})`

const exactGap = (before: string, after: string) =>
  /[*_~`]$/u.test(before) || /^[*_~`]/u.test(after)
    ? String.raw`${between}${noBlankLine}\s{1,${phraseGap}}`
    : String.raw`${between}(?![\s*_~\x60]{${phraseGap + 1}})${marks}${noBlankLine}\s+${noFence}${marks}`

export const wordsTogether = (words: ReadonlyArray<string>, exact: boolean, voiced = false) => {
  if (words.length < 2 || words.some((word) => word.length === 0)) {
    return null
  }

  const escaped = words.map((word) => accentedWordPattern(word, voiced))

  if (!exact) {
    return new RegExp(
      String.raw`(?<![\p{L}\p{N}])${escaped.join(between + withinParagraph)}${between}(?!${combiningAccentSource}*[\p{L}\p{N}])`,
      'giu',
    )
  }

  const joined = escaped.map(
    (word, index) =>
      (index === 0 ? '' : exactGap(words[index - 1] ?? '', words[index] ?? '')) + word,
  )

  return new RegExp(joined.join('') + accents(''), 'giu')
}

const fenceLine = /^ {0,3}(`{3,}|~{3,})/u
const headingLine = /^ {0,3}#{1,6}(?:\s|$)/u

const closesFence = (opener: string, fence: string) =>
  opener.startsWith(fence.charAt(0)) && opener.length >= fence.length

const headingEnds = (text: string) => {
  const ends = new Set<number>()
  let fence = ''
  let start = 0

  for (const line of text.split('\n')) {
    const opener = fenceLine.exec(line)?.[1]

    if (opener !== undefined) {
      fence = fence === '' ? opener : closesFence(opener, fence) ? '' : fence
    } else if (fence === '' && headingLine.test(line)) {
      ends.add(start + line.length)
    }

    start += line.length + 1
  }

  return ends
}

export const findPhrase = (
  text: string,
  searched: string,
  pattern: RegExp,
  from = 0,
): SearchRange | null => {
  const endsWord = wordEnds(text)
  let headings: ReadonlySet<number> | undefined

  const crossesHeading = ({ start, end }: SearchRange) => {
    for (
      let at = text.indexOf('\n', start);
      at !== -1 && at < end;
      at = text.indexOf('\n', at + 1)
    ) {
      headings ??= headingEnds(text)

      if (headings.has(at)) {
        return true
      }
    }

    return false
  }

  pattern.lastIndex = from

  for (let match = pattern.exec(searched); match !== null; match = pattern.exec(searched)) {
    const range = { start: match.index, end: match.index + match[0].length }

    if (startsWordAt(text, range.start) && endsWord(range.end) && !crossesHeading(range)) {
      return range
    }

    pattern.lastIndex = nextCharacter(searched, match.index)
  }

  return null
}

const straight = (text: string) => text.replaceAll(/[‘’]/gu, "'")

export const phraseFinder = (query: string) => {
  const { words, exact } = messageTokens(query)
  const phrase = wordsTogether(words, exact)

  const folded = wordsTogether(
    words.map((word) => stripAccents(foldInPlace(word))),
    exact,
    true,
  )

  const accented = hasNonAscii(query)

  return (text: string, plain: string, foldedText: () => string) =>
    (phrase && findPhrase(text, straight(plain), phrase)) ??
    (folded && (accented || hasNonAscii(text))
      ? findPhrase(text, straight(foldedText()), folded)
      : null)
}
