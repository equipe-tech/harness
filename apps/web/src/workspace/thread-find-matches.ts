import type { FindDocument } from './thread-find-text.ts'
import { findOccurrences } from './thread-search.ts'

export type FindMatch = { readonly row: string; readonly occurrence: number }

type RowCount = { readonly row: string; readonly count: number }

export const countMatches = ({ segments }: Pick<FindDocument, 'segments'>, query: string) =>
  segments.reduce((total, text) => total + findOccurrences(text, query).length, 0)

const startIndex = (rows: ReadonlyArray<RowCount>, total: number, start: FindMatch | undefined) => {
  const row = rows.findIndex((candidate) => candidate.row === start?.row)

  if (start === undefined || row < 0) {
    return 0
  }

  const before = rows.slice(0, row).reduce((sum, { count }) => sum + count, 0)
  const index = before + Math.min(start.occurrence, rows[row]?.count ?? 0)

  return index >= total ? 0 : index
}

export const selectMatch = (
  rows: ReadonlyArray<RowCount>,
  start: FindMatch | undefined,
  offset: number,
) => {
  const total = rows.reduce((sum, { count }) => sum + count, 0)

  if (total === 0) {
    return { total, index: 0, match: undefined }
  }

  const index = (((startIndex(rows, total, start) + offset) % total) + total) % total
  let occurrence = index

  for (const { row, count } of rows) {
    if (occurrence < count) {
      return { total, index, match: { row, occurrence } }
    }

    occurrence -= count
  }

  return { total, index, match: undefined }
}
