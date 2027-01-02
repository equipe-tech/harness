import { phraseFinder } from '@harness/contracts/message-phrase'
import { messageTokens } from '@harness/contracts/message-query'
import {
  accentedWordPattern,
  foldInPlace,
  hasNonAscii,
  insideHexIds,
  isDecomposed,
  lowerInPlace,
  startsWordAt,
  stripAccents,
  wordEnds,
  wordHits,
} from '@harness/contracts/message-words'

export const phraseBonus = 0.25
export const prefixQuality = 0.8

const nearBonus = 0.1
const nearSpan = 60
const insideQuality = 0.3
const wordStartLength = 4

type Found = { readonly at: ReadonlyArray<number>; readonly quality: number }

const findWord = (text: string, searched: string, word: string | RegExp, first: boolean) => {
  const insideHexId = insideHexIds(text)
  const endsWord = wordEnds(text)
  let quality = 0
  let at: Array<number> = []

  const gradeAt = (start: number, end: number) => {
    if (!startsWordAt(text, start)) {
      return insideQuality
    }

    return endsWord(end) ? 1 : prefixQuality
  }

  for (const hit of wordHits(searched, word)) {
    const found = insideHexId(hit) ? 0 : gradeAt(hit.start, hit.end)

    if (found > quality) {
      quality = found

      at = [hit.start]

      if (first && quality === 1) {
        break
      }
    } else if (!first && found > 0 && found === quality) {
      at.push(hit.start)
    }
  }

  return at.length === 0 ? undefined : { at, quality }
}

const shortestSpan = (places: ReadonlyArray<ReadonlyArray<number>>) => {
  const hits = places
    .flatMap((at, word) => at.map((index) => ({ index, word })))
    .sort((left, right) => left.index - right.index)

  const counts = places.map(() => 0)

  const count = (word: number, change: number) => {
    const next = (counts[word] ?? 0) + change

    counts[word] = next

    return next
  }

  let best = { start: hits[0]?.index ?? 0, length: Number.POSITIVE_INFINITY }
  let covered = 0
  let left = 0

  for (const hit of hits) {
    if (count(hit.word, 1) === 1) {
      covered += 1
    }

    for (let first = hits[left]; first && covered === places.length; first = hits[left]) {
      if (hit.index - first.index < best.length) {
        best = { start: first.index, length: hit.index - first.index }
      }

      if (count(first.word, -1) === 0) {
        covered -= 1
      }

      left += 1
    }
  }

  return best
}

const searchedWord = (word: string, grades: boolean) => {
  const folded = stripAccents(foldInPlace(word))

  return {
    word,
    folded,
    accented: new RegExp(accentedWordPattern(folded, true), 'gu'),
    nonAscii: hasNonAscii(word),
    mustStart: Array.from(word).length < wordStartLength,
    grades,
  }
}

type SearchedWord = ReturnType<typeof searchedWord>

const readText = (text: string) => {
  let folded: string | undefined
  let decomposed: boolean | undefined

  return {
    text,
    plain: lowerInPlace(text),
    nonAscii: hasNonAscii(text),
    folded: () => (folded ??= foldInPlace(text)),
    decomposed: () => (decomposed ??= isDecomposed(text)),
  }
}

type ReadText = ReturnType<typeof readText>

const betterOf = (plain: Found | undefined, folded: Found | undefined) =>
  folded !== undefined && (plain === undefined || folded.quality >= plain.quality) ? folded : plain

const foldedWord = (source: ReadText, { folded, accented }: SearchedWord, first: boolean) =>
  folded.length === 0
    ? undefined
    : findWord(source.text, source.folded(), source.decomposed() ? accented : folded, first)

const locateWord = (source: ReadText, searched: SearchedWord, first: boolean) => {
  const found = findWord(source.text, source.plain, searched.word, first)
  const folds = found?.quality !== 1 && (searched.nonAscii || source.nonAscii)
  const located = folds ? betterOf(found, foldedWord(source, searched, first)) : found

  return located?.quality === insideQuality && searched.mustStart ? undefined : located
}

const locateWords = (source: ReadText, searched: ReadonlyArray<SearchedWord>) => {
  const positions: Array<Found['at']> = []
  let quality = 1

  for (const word of searched) {
    const found = locateWord(source, word, searched.length === 1)

    if (found === undefined) {
      return undefined
    }

    quality = word.grades ? Math.min(quality, found.quality) : quality

    positions.push(found.at)
  }

  return { quality, positions }
}

type GradedText = { readonly quality: number; readonly offset: number }

export const messageMatcher = (query: string) => {
  const { long, short, words, exact } = messageTokens(query)

  const searched = [
    ...long.map((word) => searchedWord(word, true)),
    ...short.map((word) => searchedWord(word, false)),
  ]

  const findTogether = phraseFinder(query)

  const gradeApart = (quality: number, positions: ReadonlyArray<Found['at']>): GradedText => {
    const near = shortestSpan(positions)
    const close = near.length <= nearSpan

    return {
      quality: long.length > 1 && close ? quality + nearBonus : quality,
      offset:
        short.length > 0 && long.length > 0 && !close
          ? shortestSpan(positions.slice(0, long.length)).start
          : near.start,
    }
  }

  return (text: string): GradedText | undefined => {
    const source = readText(text)
    const located = locateWords(source, searched)

    if (located === undefined) {
      return undefined
    }

    const { quality, positions } = located
    const together = findTogether(text, source.plain, source.folded)

    if (together !== null) {
      return { quality: quality + phraseBonus, offset: together.start }
    }

    return exact && (words.length > 1 || quality < 1) ? undefined : gradeApart(quality, positions)
  }
}
