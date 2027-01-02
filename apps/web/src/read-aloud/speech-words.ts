export type TextRange = { readonly start: number; readonly end: number }

const closingGuillemet = /(?:[ \u00A0\u202F]*»["'”’)\]]*)?/u.source

const closingMarks = /["'”’“)\]）」』]*/u.source + closingGuillemet

const sentenceEnd = new RegExp(`[.!?؟۔।॥…:;。！？：；]${closingMarks}$`, 'u')

const spacedEnd = `[.!?۔।॥]${closingMarks}`

const cjkEnd = /[。！？]["'”’）」』]?[”’）」』]*/u.source

const arabicQuestion = /؟["'”’)\]]?[”’)\]]*/u.source + closingGuillemet

const chunkEnds = new RegExp(String.raw`(?:${spacedEnd}|${arabicQuestion})(?=\s)|${cjkEnd}`, 'gu')

const restartEnds = new RegExp(
  String.raw`${spacedEnd}\s+|(?:${arabicQuestion}|${cjkEnd})\s*|\n`,
  'gu',
)

const spokenWord = /[^\s。！？؟]*[。！？؟]+["'”’)\]）」』]?[”’)\]）」』]*|[^\s。！？؟]+/gu

const highSurrogate = /[\uD800-\uDBFF]/u

export const isSpace = (character: string) => /\s/u.test(character)

export const endsSentence = (text: string) => sentenceEnd.test(text)

export const wordsOf = (text: string) => text.matchAll(spokenWord)

export const sentenceEnds = (text: string): ReadonlyArray<number> => {
  const ends: Array<number> = []

  for (const match of text.matchAll(restartEnds)) {
    const end = match.index + match[0].length

    if (end < text.length && text.slice(ends.at(-1) ?? 0, end).trim() !== '') {
      ends.push(end)
    }
  }

  return [...ends, text.length]
}

const pieceEnd = (rest: string, limit: number) => {
  let end = 0

  for (const match of rest.slice(0, limit + 1).matchAll(chunkEnds)) {
    const candidate = match.index + match[0].length

    if (candidate <= limit) {
      end = candidate
    }
  }

  if (end === 0) {
    end = rest.slice(0, limit).lastIndexOf(' ')
  }

  const at = end > 0 ? end : limit

  return highSurrogate.test(rest.charAt(at - 1)) ? at - 1 : at
}

const longestPiece = 3500

export const speechPieces = (text: string, limit = longestPiece) => {
  const pieces: Array<{ readonly start: number; readonly text: string }> = []
  let rest = text.trim()
  let start = text.length - text.trimStart().length

  while (rest.length > limit) {
    const end = pieceEnd(rest, limit)
    const next = rest.slice(end)

    pieces.push({ start, text: rest.slice(0, end).trim() })

    rest = next.trim()

    start += end + next.length - next.trimStart().length
  }

  return rest === '' ? pieces : [...pieces, { start, text: rest }]
}

const unspacedAround = (text: string, at: number): TextRange => {
  let start = at
  let end = at

  while (start > 0 && !isSpace(text.charAt(start - 1))) {
    start -= 1
  }

  while (end < text.length && !isSpace(text.charAt(end))) {
    end += 1
  }

  return { start, end }
}

export const spokenWordAt = (text: string, index: number): TextRange => {
  let at = Math.max(0, Math.min(index, text.length))

  while (at < text.length && isSpace(text.charAt(at))) {
    at += 1
  }

  const around = unspacedAround(text, at)

  for (const word of wordsOf(text.slice(around.start, around.end))) {
    const start = around.start + word.index
    const end = start + word[0].length

    if (end > at) {
      return { start, end }
    }
  }

  return around
}
