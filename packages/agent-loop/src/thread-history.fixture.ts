import { SqliteClient } from '@effect/sql-sqlite-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { installHistoryRevisions } from './history-revisions.ts'

export const thread = ThreadId.make('held')

export const historyTable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`CREATE TABLE thread_events (
    thread_id TEXT NOT NULL, sequence INTEGER NOT NULL, payload TEXT NOT NULL,
    recorded_at INTEGER, output_zstd BLOB, PRIMARY KEY (thread_id, sequence)
  ) WITHOUT ROWID`

  yield* installHistoryRevisions(sql)

  return sql
})

export const seeded = Effect.gen(function* () {
  const sql = yield* historyTable

  yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('held', 1, '{"_tag":"RunEnded","runId":"run"}', 1)`

  return sql
})

export const memory = SqliteClient.layer({ filename: ':memory:' })
