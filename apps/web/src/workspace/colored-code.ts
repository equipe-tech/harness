import type { ColoredCode, HighlightInput } from './code-colors.ts'

const budget = 1_000_000

const entries = new Map<string, ColoredCode>()

let size = 0

const keyOf = (language: string, source: string) => `${language}\u0000${source}`

const forget = (key: string, { source }: ColoredCode) => {
  if (entries.delete(key)) {
    size -= source.length
  }
}

export const finishedCode = (language: string, source: string) => {
  const key = keyOf(language, source)
  const found = entries.get(key)

  if (found !== undefined) {
    entries.delete(key)

    entries.set(key, found)
  }

  return found
}

export const finishedSources = ({ language, sources }: HighlightInput) => {
  const finished = sources.flatMap((source) => finishedCode(language, source) ?? [])

  return finished.length === sources.length ? finished : undefined
}

export const overlappingCode = (language: string, source: string) => {
  let longest = finishedCode(language, source)

  if (longest !== undefined) {
    return longest
  }

  for (const entry of entries.values()) {
    if (
      entry.language === language &&
      entry.source.length > (longest?.source.length ?? 0) &&
      (source.startsWith(entry.source) || entry.source.startsWith(source))
    ) {
      longest = entry
    }
  }

  return longest
}

export const rememberCode = (code: ColoredCode) => {
  if (code.source.length > budget || finishedCode(code.language, code.source) !== undefined) {
    return
  }

  entries.set(keyOf(code.language, code.source), code)

  size += code.source.length

  for (const [key, oldest] of entries) {
    if (size <= budget) {
      break
    }

    forget(key, oldest)
  }
}

export const forgetOutgrown = ({ language, source }: ColoredCode, current: ColoredCode) => {
  const key = keyOf(language, source)
  const outgrown = entries.get(key)

  if (
    outgrown !== undefined &&
    source.length < current.source.length &&
    current.source.startsWith(source)
  ) {
    forget(key, outgrown)
  }
}
