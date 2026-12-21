import { Schema } from 'effect'

import { CellValues } from './cell-values.ts'

const encodedLimit = 4 * 1024 * 1024

export const cellSnapshotSql = `
  SELECT CASE WHEN length(CAST(entries AS BLOB)) <= ${encodedLimit} THEN entries END AS entries
  FROM thread_cell_values WHERE thread_id = ?
`

export const CellSnapshot = Schema.Struct({ entries: Schema.fromJsonString(CellValues) })
