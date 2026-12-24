import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { readHistoryRows } from './saved-thread-history.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { historyTailSql } from './thread-admission-query.ts'
import { AdmittedTail } from './thread-admission.ts'

const HistoryVersion = Schema.Struct({ revision: Schema.Natural, schema: Schema.Int })
const decodeVersion = Schema.decodeUnknownEffect(HistoryVersion)

export const historyRows = (
  sql: SqlClient.SqlClient,
  allowance: (rows: ReadonlyArray<SavedRow>) => number,
) => {
  const select = Effect.fnUntraced(function* (threadId: ThreadId, after: number, retain = true) {
    const rows =
      (yield* AdmittedTail)(threadId, after) ??
      (yield* sql.unsafe<SavedRow>(historyTailSql, [after, threadId]))

    return yield* decodeRows(rows, after, retain)
  })

  const decodeRows = Effect.fnUntraced(function* (
    rows: ReadonlyArray<SavedRow>,
    after: number,
    retain = true,
  ) {
    const [head] = rows

    return {
      version:
        head === undefined || (after > 0 && head.sequence !== after)
          ? undefined
          : yield* decodeVersion(head),
      ...(yield* readHistoryRows(rows, after, retain ? allowance(rows) : Infinity)),
    }
  })

  return { select, decodeRows }
}
