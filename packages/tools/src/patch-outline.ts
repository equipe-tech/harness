import { Option } from 'effect'

import { parsePatch } from './codex-patch/patch-parser.ts'
import type { PatchHunk } from './codex-patch/patch-parser.ts'

export type PatchOutline = {
  readonly paths: ReadonlyArray<string>
  readonly lines: { readonly added: number; readonly removed: number } | undefined
}

const parsed = Option.liftThrowable(parsePatch)

const changedLines = (hunk: Exclude<PatchHunk, { kind: 'delete' }>) =>
  hunk.kind === 'add'
    ? [{ added: hunk.contents.split('\n').length - 1, removed: 0 }]
    : hunk.chunks.map(({ before, after, unchanged }) => ({
        added: after.length - unchanged.length,
        removed: before.length - unchanged.length,
      }))

const countLines = (hunks: ReadonlyArray<PatchHunk>) => {
  const counts = hunks.flatMap((hunk) => (hunk.kind === 'delete' ? [] : changedLines(hunk)))

  return hunks.some(({ kind }) => kind === 'delete')
    ? undefined
    : {
        added: counts.reduce((total, { added }) => total + added, 0),
        removed: counts.reduce((total, { removed }) => total + removed, 0),
      }
}

export const outlinePatch = (input: string): Option.Option<PatchOutline> =>
  Option.map(parsed(input), (hunks) => ({
    paths: [
      ...new Set(
        hunks.map((hunk) => (hunk.kind === 'update' ? (hunk.moveTo ?? hunk.path) : hunk.path)),
      ),
    ],
    lines: countLines(hunks),
  }))
