import type { DiffFile } from '@harness/contracts/pull-request-detail'

import { codeLanguage, codeLines, codeSource } from './code-colors.ts'
import type { CodeLine, ColoredCode } from './code-colors.ts'
import { diffBlocks, firstRows } from './diff-lines.ts'
import type { DiffBlock, DiffLine, DiffSide } from './diff-lines.ts'
import { changedWords } from './diff-words.ts'

export type CodePiece = {
  readonly text: string
  readonly syntax: string | undefined
  readonly changed: boolean
}

export type DiffCode = Readonly<Record<DiffSide, ReadonlyMap<number, ReadonlyArray<CodePiece>>>>

type ChangedRanges = ReturnType<typeof changedWords>['before']

const extensionOf = (path: string) => {
  const name = path.slice(path.lastIndexOf('/') + 1)

  return name.slice(name.lastIndexOf('.') + 1)
}

const codePieces = (tokens: CodeLine, ranges: ChangedRanges) => {
  const pieces: Array<CodePiece> = []
  let offset = 0

  for (const { text, syntax } of tokens) {
    const end = offset + text.length
    let from = offset

    const push = (to: number, changed: boolean) => {
      if (to > from) {
        pieces.push({ text: text.slice(from - offset, to - offset), syntax, changed })

        from = to
      }
    }

    for (const range of ranges) {
      push(Math.min(range.from, end), false)

      push(Math.min(range.to, end), true)
    }

    push(end, false)

    offset = end
  }

  return pieces
}

const hunksOf = (blocks: ReadonlyArray<DiffBlock>) => {
  const hunks: Array<Array<Exclude<DiffBlock, { _tag: 'Gap' }>>> = [[]]

  for (const block of blocks) {
    if (block._tag === 'Gap') {
      hunks.push([])
    } else {
      hunks.at(-1)?.push(block)
    }
  }

  return hunks
}

const markedLines = (blocks: ReadonlyArray<DiffBlock>) => {
  const before = new Map<number, ChangedRanges>()
  const after = new Map<number, ChangedRanges>()

  for (const block of blocks) {
    if (block._tag === 'Change') {
      for (const [index, left] of block.before.entries()) {
        const right = block.after[index]

        if (right !== undefined) {
          const ranges = changedWords(left.text, right.text)

          before.set(left.number, ranges.before)

          after.set(right.number, ranges.after)
        }
      }
    }
  }

  return { before, after }
}

type HunkSide = {
  readonly side: DiffSide
  readonly numbers: ReadonlyArray<number>
  readonly source: string
}

type DiffRows = {
  readonly blocks: ReadonlyArray<DiffBlock>
  readonly omitted: number
  readonly language: string | null
  readonly sources: ReadonlyArray<string>
  readonly code: (colored: ReadonlyArray<ColoredCode>) => DiffCode
}

const preparedRows = (
  path: string,
  blocks: ReadonlyArray<DiffBlock>,
  omitted: number,
): DiffRows => {
  const language = codeLanguage(extensionOf(path)) ?? null
  const marked = markedLines(blocks)

  const hunkSide = (side: DiffSide, lines: ReadonlyArray<DiffLine>): HunkSide => {
    const source = lines.map(({ text }) => text).join('\n')

    return {
      side,
      numbers: lines.map(({ number }) => number),
      source: language === null ? source : codeSource(source),
    }
  }

  const sides = hunksOf(blocks).flatMap((hunk) => [
    hunkSide(
      'Before',
      hunk.flatMap(({ before }) => before),
    ),
    hunkSide(
      'After',
      hunk.flatMap(({ after }) => after),
    ),
  ])

  let latest: { readonly colored: ReadonlyArray<ColoredCode>; readonly code: DiffCode } | undefined

  return {
    blocks,
    omitted,
    language,
    sources: sides.map(({ source }) => source),
    code: (colored) => {
      if (latest?.colored === colored) {
        return latest.code
      }

      const code = {
        Before: new Map<number, ReadonlyArray<CodePiece>>(),
        After: new Map<number, ReadonlyArray<CodePiece>>(),
      }

      for (const [index, { side, numbers, source }] of sides.entries()) {
        const ranges = side === 'Before' ? marked.before : marked.after
        const lines = codeLines(source, colored[index])

        for (const [line, number] of numbers.entries()) {
          code[side].set(number, codePieces(lines[line] ?? [], ranges.get(number) ?? []))
        }
      }

      latest = { colored, code }

      return code
    },
  }
}

type Prepared = { readonly limit: number; readonly split: boolean; readonly rows: DiffRows }

const prepared = new WeakMap<DiffFile, Prepared>()

export const diffRows = (file: DiffFile, limit: number, split: boolean): DiffRows => {
  const cached = prepared.get(file)

  if (cached?.limit === limit && cached.split === split) {
    return cached.rows
  }

  const { shown, omitted } = firstRows(diffBlocks(file.patch ?? ''), limit, split)

  const rows =
    omitted === 0 && cached?.rows.omitted === 0
      ? cached.rows
      : preparedRows(file.path, shown, omitted)

  prepared.set(file, { limit, split, rows })

  return rows
}
