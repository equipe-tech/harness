type TextRange = { readonly from: number; readonly to: number }

type ChangedWords = {
  readonly before: ReadonlyArray<TextRange>
  readonly after: ReadonlyArray<TextRange>
}

const words = /[\p{L}\p{N}_$]+|\s+|[^\p{L}\p{N}_$\s]/gu

const comparedPairs = 40_000

const keptShare = 0.3

const unmarked: ChangedWords = { before: [], after: [] }

const wordsOf = (text: string) => text.match(words) ?? []

const sharedStart = (before: ReadonlyArray<string>, after: ReadonlyArray<string>) => {
  const limit = Math.min(before.length, after.length)
  let count = 0

  while (count < limit && before[count] === after[count]) {
    count++
  }

  return count
}

const commonLengths = (before: ReadonlyArray<string>, after: ReadonlyArray<string>) => {
  const width = after.length + 1
  const lengths = new Uint16Array((before.length + 1) * width)
  const at = (row: number, column: number) => lengths[row * width + column] ?? 0

  for (let row = before.length - 1; row >= 0; row--) {
    for (let column = after.length - 1; column >= 0; column--) {
      lengths[row * width + column] =
        before[row] === after[column]
          ? at(row + 1, column + 1) + 1
          : Math.max(at(row + 1, column), at(row, column + 1))
    }
  }

  return at
}

const keptWords = (before: ReadonlyArray<string>, after: ReadonlyArray<string>) => {
  const kept = { before: new Set<number>(), after: new Set<number>() }

  if (before.length * after.length > comparedPairs) {
    return kept
  }

  const at = commonLengths(before, after)
  let row = 0
  let column = 0

  while (row < before.length && column < after.length) {
    if (before[row] === after[column]) {
      kept.before.add(row++)

      kept.after.add(column++)
    } else if (at(row + 1, column) >= at(row, column + 1)) {
      row++
    } else {
      column++
    }
  }

  return kept
}

const changedRanges = (
  text: ReadonlyArray<string>,
  start: number,
  end: number,
  kept: ReadonlySet<number>,
) => {
  const ranges: Array<TextRange> = []
  let offset = 0
  let gap = ''

  for (const [index, word] of text.entries()) {
    const to = offset + word.length

    if (index < start || index >= end || kept.has(index - start) || word.trim() === '') {
      gap += word
    } else {
      const last = ranges.at(-1)

      if (last !== undefined && gap.trim() === '') {
        ranges[ranges.length - 1] = { from: last.from, to }
      } else {
        ranges.push({ from: offset, to })
      }

      gap = ''
    }

    offset = to
  }

  return ranges
}

const visibleLength = (text: string) => text.replaceAll(/\s+/gu, '').length

const changedLength = (text: string, ranges: ReadonlyArray<TextRange>) =>
  ranges.reduce((total, { from, to }) => total + visibleLength(text.slice(from, to)), 0)

export const changedWords = (before: string, after: string): ChangedWords => {
  const left = wordsOf(before)
  const right = wordsOf(after)
  const start = sharedStart(left, right)

  const end = sharedStart(left.slice(start).toReversed(), right.slice(start).toReversed())

  const leftEnd = left.length - end
  const rightEnd = right.length - end
  const kept = keptWords(left.slice(start, leftEnd), right.slice(start, rightEnd))

  const ranges = {
    before: changedRanges(left, start, leftEnd, kept.before),
    after: changedRanges(right, start, rightEnd, kept.after),
  }

  const longest = Math.max(visibleLength(before), visibleLength(after))

  const changed = Math.max(changedLength(before, ranges.before), changedLength(after, ranges.after))

  return longest - changed < longest * keptShare ? unmarked : ranges
}
