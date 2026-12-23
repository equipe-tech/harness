import type { DiffFile } from '@harness/contracts/pull-request-detail'

import { highlightOnce } from './code-highlight.ts'
import { diffBlocks, firstRows } from './diff-lines.ts'
import type { DiffBlock, DiffLine, DiffSide } from './diff-lines.ts'
import { changedWords } from './diff-words.ts'

type CodeTokens = ReturnType<typeof highlightOnce>[number]

export type CodePiece = {
  readonly text: string
  readonly syntax: string | undefined
  readonly changed: boolean
}

type CodeLines = Readonly<Record<DiffSide, ReadonlyMap<number, ReadonlyArray<CodePiece>>>>

export type DiffRows = {
  readonly blocks: ReadonlyArray<DiffBlock>
  readonly omitted: number
  readonly code: CodeLines
}

type ChangedRanges = ReturnType<typeof changedWords>['before']

const extensionOf = (path: string) => {
  const name = path.slice(path.lastIndexOf('/') + 1)

  return name.slice(name.lastIndexOf('.') + 1)
}

const codePieces = (tokens: CodeTokens, ranges: ChangedRanges) => {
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

const sideLines = (
  language: string,
  hunks: ReadonlyArray<ReadonlyArray<DiffLine>>,
  marked: ReadonlyMap<number, ChangedRanges>,
) => {
  const lines = new Map<number, ReadonlyArray<CodePiece>>()

  for (const hunk of hunks) {
    const tokens = highlightOnce(language, hunk.map(({ text }) => text).join('\n'))

    for (const [index, { number }] of hunk.entries()) {
      lines.set(number, codePieces(tokens[index] ?? [], marked.get(number) ?? []))
    }
  }

  return lines
}

const codeLines = (path: string, blocks: ReadonlyArray<DiffBlock>): CodeLines => {
  const language = extensionOf(path)
  const hunks = hunksOf(blocks)
  const marked = markedLines(blocks)

  return {
    Before: sideLines(
      language,
      hunks.map((hunk) => hunk.flatMap(({ before }) => before)),
      marked.before,
    ),
    After: sideLines(
      language,
      hunks.map((hunk) => hunk.flatMap(({ after }) => after)),
      marked.after,
    ),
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
      : { blocks: shown, omitted, code: codeLines(file.path, shown) }

  prepared.set(file, { limit, split, rows })

  return rows
}
