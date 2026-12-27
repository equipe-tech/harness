import { ReaderPriority, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { lifecycleEvent, ThreadStore } from '@harness/agent-loop/thread-store'
import { Effect, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import { pace, watchChanges } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'

const readContinuable = (database: string) =>
  Effect.gen(function* () {
    yield* ThreadStore

    const sql = yield* SqlClient.SqlClient

    const rows = yield* sql`
      SELECT 1 FROM background_waits w JOIN threads t ON t.id = w.thread_id
      WHERE w.ready = 1 AND t.archived_at IS NULL AND (
        SELECT json_extract(payload, '$._tag') = 'RunEnded' AND json_type(payload, '$.failure') IS NULL
        FROM thread_events WHERE thread_id = w.thread_id AND ${lifecycleEvent(sql)}
        ORDER BY sequence DESC LIMIT 1
      )
      LIMIT 1
    `

    return rows.length > 0
  }).pipe(
    Effect.provide([ThreadStore.sqlite(database), threadDatabaseReader(database)]),
    Effect.provideService(ReaderPriority, 'Maintenance'),
  )

export const continuableWaits = (
  database: string,
  changes: Pick<ThreadChanges, 'subscribeWorkspace'>,
): Stream.Stream<boolean> =>
  watchChanges(
    changes.subscribeWorkspace(() => false),
    '1 minute',
    (inbox, clock) => {
      const reads = pace(clock, 1_000_000_000n)
      let started = false

      return Effect.gen(function* () {
        if (started) {
          yield* inbox.takeAfter(reads.remaining)
        }

        started = true

        reads.mark()

        return yield* readContinuable(database)
      }).pipe(
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning('Could not read the waits that keep the machine awake.', { error }),
            undefined,
          ),
        ),
      )
    },
  ).pipe(Stream.changes)
