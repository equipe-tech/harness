import type { TextRange } from './speech-words.ts'
import { wordsOf } from './speech-words.ts'

type ComparedWord = TextRange & { readonly key: string }

type Words = ReadonlyArray<ComparedWord>

const alignWindow = 8

const resyncRun = 3

const linearResyncs = 256

export const comparedWords = (text: string): Words => {
  const words: Array<ComparedWord> = []

  for (const match of wordsOf(text)) {
    const key = match[0].toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, '')

    if (key !== '') {
      words.push({ key, start: match.index, end: match.index + match[0].length })
    }
  }

  return words
}

const agree = (expected: Words, shown: Words, from: number, to: number, length: number) => {
  for (let offset = 0; offset < length; offset++) {
    const left = expected[from + offset]
    const right = shown[to + offset]

    if (left === undefined || right === undefined) {
      return offset > 0
    }

    if (left.key !== right.key) {
      return false
    }
  }

  return true
}

const runKey = (words: Words, from: number) =>
  words
    .slice(from, from + resyncRun)
    .map(({ key }) => key)
    .join(' ')

const resyncIndex = (shown: Words, after: number) => {
  const index = new Map<string, Array<number>>()

  for (let position = after + 1; position + resyncRun <= shown.length; position++) {
    index.getOrInsertComputed(runKey(shown, position), () => []).push(position)
  }

  return index
}

const resyncs = (expected: Words, shown: Words) => {
  let index: Map<string, Array<number>> | undefined
  let steps = 0

  const scan = (from: number, first: number, bounded: boolean) => {
    for (let at = first; at < shown.length; at++) {
      if (bounded && steps >= linearResyncs) {
        return { at, found: false }
      }

      steps += bounded ? 1 : 0

      if (agree(expected, shown, from, at, resyncRun)) {
        return { at, found: true }
      }
    }

    return undefined
  }

  const indexed = (from: number, after: number) => {
    index ??= resyncIndex(shown, after)

    const positions = index.get(runKey(expected, from)) ?? []

    while (positions[0] !== undefined && positions[0] <= after) {
      positions.shift()
    }

    return positions[0] ?? scan(from, Math.max(after + 1, shown.length - resyncRun + 1), false)?.at
  }

  return (from: number, after: number) => {
    if (from + resyncRun > expected.length) {
      return scan(from, after + 1, false)?.at
    }

    if (index === undefined) {
      const scanned = scan(from, after + 1, true)

      if (scanned === undefined || scanned.found) {
        return scanned?.at
      }
    }

    return indexed(from, after)
  }
}

const nearby = (expected: Words, shown: Words, i: number, j: number, synced: boolean) => {
  for (let distance = 0; distance <= alignWindow; distance++) {
    for (let skip = 0; skip <= distance; skip++) {
      const length = distance === 0 && synced ? 1 : 2

      if (agree(expected, shown, i + skip, j + distance - skip, length)) {
        return { i: i + skip, j: j + distance - skip }
      }
    }
  }

  return undefined
}

export const alignWords = (expected: Words, shown: Words): ReadonlyArray<number> => {
  const anchors = Array.from(expected, () => -1)
  const resync = resyncs(expected, shown)
  let i = 0
  let j = 0
  let synced = false

  while (i < expected.length && j < shown.length) {
    const found = nearby(expected, shown, i, j, synced)
    const at = found?.j ?? resync(i, j)

    synced = at !== undefined

    if (at === undefined) {
      i += 1
    } else {
      const matched = found?.i ?? i

      anchors[matched] = at

      i = matched + 1

      j = at + 1
    }
  }

  return anchors
}
