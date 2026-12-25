import { coloredLineLimit } from './code-colors.ts'
import type { ColoredCode, HighlightInput } from './code-colors.ts'

type Entry = { readonly code: ColoredCode; owner: symbol | undefined }

const budget = 1_000_000

const entries = new Map<string, Entry>()

const openings = new Map<string, Set<ColoredCode>>()

let size = 0

const keyOf = (language: string, source: string) => `${language}\u0000${source}`

const openingOf = (source: string) => {
  const end = source.indexOf('\n')

  return source.slice(0, Math.min(end === -1 ? source.length : end, coloredLineLimit))
}

const forget = (key: string, { code }: Entry) => {
  const opening = keyOf(code.language, openingOf(code.source))
  const alike = openings.get(opening)

  entries.delete(key)

  alike?.delete(code)

  if (alike?.size === 0) {
    openings.delete(opening)
  }

  size -= code.source.length
}

export const finishedCode = (language: string, source: string, owner?: symbol) => {
  const key = keyOf(language, source)
  const found = entries.get(key)

  if (found === undefined) {
    return undefined
  }

  if (found.owner !== owner) {
    found.owner = undefined
  }

  entries.delete(key)

  entries.set(key, found)

  return found.code
}

export const finishedSources = ({ language, sources }: HighlightInput, owner?: symbol) => {
  const finished = sources.flatMap((source) => finishedCode(language, source, owner) ?? [])

  return finished.length === sources.length ? finished : undefined
}

const reusedLength = (source: string, colored: string) => {
  let end = 0

  while (end < colored.length && source[end] === colored[end]) {
    end += 1
  }

  return end === colored.length || colored[end] === '\n'
    ? end
    : source.slice(0, end).lastIndexOf('\n') + 1
}

export const overlappingCode = (language: string, source: string) => {
  const finished = finishedCode(language, source)

  if (finished !== undefined) {
    return finished
  }

  const opening = openingOf(source)

  for (let end = opening.length; end === opening.length || end > 0; end -= 1) {
    let best: ColoredCode | undefined
    let most = 0

    for (const code of openings.get(keyOf(language, opening.slice(0, end))) ?? []) {
      const reused = reusedLength(source, code.source)

      if (reused > most) {
        best = code

        most = reused
      }
    }

    if (best !== undefined) {
      return finishedCode(language, best.source)
    }
  }

  return undefined
}

export const rememberCode = (code: ColoredCode, owner: symbol) => {
  const { language, source } = code

  if (source.length > budget || finishedCode(language, source, owner) !== undefined) {
    return
  }

  const opening = keyOf(language, openingOf(source))
  const alike = openings.get(opening) ?? new Set()

  openings.set(opening, alike.add(code))

  entries.set(keyOf(language, source), { code, owner })

  size += source.length

  for (const [key, oldest] of entries) {
    if (size <= budget) {
      break
    }

    forget(key, oldest)
  }
}

export const forgetOutgrown = (
  { language, source }: ColoredCode,
  current: ColoredCode,
  owner: symbol,
) => {
  const key = keyOf(language, source)
  const outgrown = entries.get(key)

  if (
    outgrown?.owner === owner &&
    source.length < current.source.length &&
    current.source.startsWith(source)
  ) {
    forget(key, outgrown)
  }
}
