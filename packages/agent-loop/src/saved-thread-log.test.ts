import { expect, test } from 'bun:test'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { readEventSources, readSavedLog } from './saved-thread-log.ts'

const logTable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`CREATE TABLE thread_events (
    thread_id TEXT NOT NULL, sequence INTEGER NOT NULL, payload TEXT NOT NULL,
    recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
  ) WITHOUT ROWID`

  return sql
})

test('the direct reader declines an oversized message before decoding its payload', () =>
  Effect.gen(function* () {
    const sql = yield* logTable

    yield* sql`INSERT INTO thread_events VALUES ('delivery', 1,
      '{"_tag":"ItemCompleted","runId":"one","responseId":"a","item":{"_tag":"AssistantText","text":"'
      || printf('%.*c', 33554432, 'x') || '"}}', 1)`

    const selected = yield* readEventSources(sql, ThreadId.make('delivery'), 1)

    expect(selected?.length).toBeUndefined()
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' })), Effect.runPromise))

test('standalone tool recall leaves payload validation to the full read', () =>
  Effect.gen(function* () {
    const sql = yield* logTable

    yield* sql`INSERT INTO thread_events VALUES ('delivery', 1,
      '{"_tag":"ToolCallFinished","runId":"one","toolCallId":"call"}', 1)`

    expect(yield* readEventSources(sql, ThreadId.make('delivery'), 1)).toBeUndefined()
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' })), Effect.runPromise))

test.each([
  ['too many rows', 16_385, 1],
  ['too many bytes', 4096, 8192],
] as const)('rejects a selection with %s before decoding its payloads', async (_, count, size) => {
  await Effect.gen(function* () {
    const sql = yield* logTable

    yield* sql`WITH RECURSIVE series(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM series WHERE n < ${count}
    ) INSERT INTO thread_events (thread_id, sequence, payload)
      SELECT 'delivery', n, ${JSON.stringify({ _tag: 'InputQueued', text: 'x'.repeat(size) })} FROM series`

    const result = yield* Effect.result(
      readSavedLog(sql, ThreadId.make('delivery'), { source: 'user' }),
    )

    expect(result).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ToolFailure',
        message: 'Log exceeds the read budget. Narrow from, through or source.',
      },
    })
  }).pipe(
    Effect.provide(SqliteClient.layer({ filename: ':memory:' })),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
