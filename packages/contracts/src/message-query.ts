import { hasCjkWord } from './message-words.ts'

const minimumLength = 3
const quoteOrSpace = /["'`“”‘’\s]/u
const doubleQuote = /["“”]/u

const unwrapQuery = (query: string) => {
  let start = 0
  let end = query.length

  while (start < end && quoteOrSpace.test(query.charAt(start))) {
    start += 1
  }

  while (end > start && quoteOrSpace.test(query.charAt(end - 1))) {
    end -= 1
  }

  return query.slice(start, end)
}

const isExactQuery = (query: string) => {
  const trimmed = query.trim()

  return (
    trimmed.length > 2 && doubleQuote.test(trimmed.charAt(0)) && doubleQuote.test(trimmed.slice(-1))
  )
}

const isSearchable = (token: string) => {
  const { length } = Array.from(token)

  return length >= minimumLength || (length === 2 && hasCjkWord(token))
}

export const messageTokens = (query: string) => {
  const words = unwrapQuery(query)
    .replaceAll(/[‘’]/gu, "'")
    .normalize('NFC')
    .toLowerCase()
    .split(/\s+/u)
    .filter((token) => token.length > 0)

  return {
    long: words.filter(isSearchable),
    short: words.filter((token) => !isSearchable(token)),
    words,
    exact: isExactQuery(query),
  }
}
