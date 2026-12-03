import type { PatchChunk } from './patch-parser.ts'

const normalizePunctuation = (line: string) =>
  line
    .trim()
    .replaceAll(/[\u2010-\u2015\u2212]/g, '-')
    .replaceAll(/[\u2018-\u201b]/g, "'")
    .replaceAll(/[\u201c-\u201f]/g, '"')
    .replaceAll(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, ' ')

const matchPasses = [
  (line: string) => line,
  (line: string) => line.trimEnd(),
  (line: string) => line.trim(),
  normalizePunctuation,
]

const seekSequence = (
  lines: ReadonlyArray<string>,
  pattern: ReadonlyArray<string>,
  start: number,
  endOfFile: boolean,
) => {
  if (pattern.length === 0) {
    return endOfFile ? lines.length : start
  }

  const last = lines.length - pattern.length
  const first = endOfFile ? Math.max(start, last) : start

  for (const normalize of matchPasses) {
    const needle = pattern.map(normalize)

    for (let i = first; i <= last; i += 1) {
      if (lines.slice(i, i + needle.length).every((line, j) => normalize(line) === needle[j])) {
        return i
      }
    }
  }

  return undefined
}

type Replacement = {
  readonly index: number
  readonly remove: number
  readonly insert: ReadonlyArray<string>
}

const findChunk = (
  lines: ReadonlyArray<string>,
  start: number,
  chunk: PatchChunk,
  path: string,
) => {
  const { before, after, endOfFile } = chunk
  const exact = seekSequence(lines, before, start, endOfFile)

  if (exact !== undefined) {
    return { index: exact, before, after }
  }

  if (before.at(-1) === '') {
    const shortened = before.slice(0, -1)
    const index = seekSequence(lines, shortened, start, endOfFile)

    if (index !== undefined) {
      return { index, before: shortened, after: after.at(-1) === '' ? after.slice(0, -1) : after }
    }
  }

  throw new Error(`Failed to find expected lines in ${path}:\n${before.join('\n')}`)
}

const chunkReplacements = (
  chunk: PatchChunk,
  { index, before, after }: ReturnType<typeof findChunk>,
): ReadonlyArray<Replacement> => {
  const replacements: Array<Replacement> = []
  let oldStart = 0
  let newStart = 0

  const replaceThrough = (oldEnd: number, newEnd: number) => {
    if (oldStart !== oldEnd || newStart !== newEnd) {
      replacements.push({
        index: index + oldStart,
        remove: oldEnd - oldStart,
        insert: after.slice(newStart, newEnd),
      })
    }
  }

  for (const [oldEnd, newEnd] of chunk.unchanged) {
    if (oldEnd >= before.length || newEnd >= after.length) {
      break
    }

    replaceThrough(oldEnd, newEnd)

    oldStart = oldEnd + 1

    newStart = newEnd + 1
  }

  replaceThrough(before.length, after.length)

  return replacements
}

const findReplacements = (
  lines: ReadonlyArray<string>,
  chunks: ReadonlyArray<PatchChunk>,
  path: string,
) => {
  const replacements: Array<Replacement> = []
  let cursor = 0

  for (const chunk of chunks) {
    if (chunk.context !== undefined) {
      const context = seekSequence(lines, [chunk.context], cursor, false)

      if (context === undefined) {
        throw new Error(`Failed to find context '${chunk.context}' in ${path}.`)
      }

      cursor = context + 1
    }

    if (chunk.before.length === 0) {
      replacements.push({ index: lines.length, remove: 0, insert: chunk.after })

      continue
    }

    const match = findChunk(lines, cursor, chunk, path)

    for (const replacement of chunkReplacements(chunk, match)) {
      replacements.push(replacement)
    }

    cursor = match.index + match.before.length
  }

  return replacements.sort((a, b) => a.index - b.index)
}

export const patchText = (contents: string, chunks: ReadonlyArray<PatchChunk>, path: string) => {
  const lines = (contents.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? []).map((line) => {
    const ending = /(?:\r\n|\r|\n)$/.exec(line)?.[0] ?? ''

    return { text: line.slice(0, line.length - ending.length), ending }
  })

  const preferred = lines.find((line) => line.ending !== '')?.ending ?? '\n'

  const replacements = findReplacements(
    lines.map(({ text }) => text),
    chunks,
    path,
  )

  const output: Array<string> = []
  let cursor = 0

  const copyThrough = (end: number) => {
    for (const line of lines.slice(cursor, end)) {
      output.push(line.text + (line.ending || preferred))
    }
  }

  for (const { index, remove, insert } of replacements) {
    copyThrough(index)

    for (const text of insert) {
      output.push(text + preferred)
    }

    cursor = index + remove
  }

  copyThrough(lines.length)

  return output.join('')
}
