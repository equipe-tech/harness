import type { Html } from 'effect/ui/html'

import { foldText } from '../palette-ranking.ts'

type Range = { start: number; end: number }

const foldedOffsets = (title: string) => {
  const offsets: Array<Range> = []
  let start = 0
  let folded = ''

  for (const letter of title) {
    const end = start + letter.length
    const base = foldText(letter)
    const last = offsets.at(-1)

    if (base === '' && last !== undefined) {
      last.end = end
    }

    for (let i = 0; i < base.length; i += 1) {
      offsets.push({ start, end })
    }

    folded += base

    start = end
  }

  return { folded, offsets }
}

const matchRanges = (title: string, words: ReadonlyArray<string>) => {
  const { folded, offsets } = foldedOffsets(title)
  const found: Array<Range> = []

  for (const word of words) {
    for (let at = folded.indexOf(word); at !== -1; at = folded.indexOf(word, at + word.length)) {
      const first = offsets[at]
      const last = offsets[at + word.length - 1]

      if (first && last) {
        found.push({ start: first.start, end: last.end })
      }
    }
  }

  const ranges: Array<Range> = []

  for (const range of found.sort((left, right) => left.start - right.start)) {
    const previous = ranges.at(-1)

    if (previous && previous.end >= range.start) {
      previous.end = Math.max(previous.end, range.end)
    } else {
      ranges.push(range)
    }
  }

  return ranges
}

export const highlightedTitle = <M>(h: Html.H<M>, title: string, words: ReadonlyArray<string>) => {
  if (words.length === 0) {
    return title
  }

  const ranges = matchRanges(title, words)

  const pieces = ranges.flatMap(({ start, end }, i) => [
    title.slice(ranges[i - 1]?.end ?? 0, start),
    h.mark.children(title.slice(start, end)),
  ])

  return [...pieces, title.slice(ranges.at(-1)?.end ?? 0)]
}
