import { ReaderPriority, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { lifecycleEvent, receiptEvent, ThreadStore } from '@harness/agent-loop/thread-store'
import { Effect, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import { pace, watchChanges } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'

const readWaits = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  const rows = yield* sql`
    SELECT 1 FROM background_waits w JOIN threads t ON t.id = w.thread_id
    WHERE w.ready = 1 AND t.archived_at IS NULL
      AND (
        SELECT CASE WHEN json_valid(payload) THEN
          json_extract(payload, '$._tag') = 'RunEnded' AND json_type(payload, '$.failure') IS NULL
        END
        FROM thread_events WHERE thread_id = w.thread_id AND ${lifecycleEvent(sql)}
        ORDER BY sequence DESC LIMIT 1
      )
      AND (w.input_id IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM thread_events queued INDEXED BY thread_events_input_receipt
        WHERE queued.thread_id = w.thread_id AND ${receiptEvent(sql)}
          AND json_extract(queued.payload, '$._tag') = 'InputQueued'
          AND NOT EXISTS (
            SELECT 1 FROM thread_events later
            WHERE later.thread_id = queued.thread_id AND later.sequence > queued.sequence
              AND CASE WHEN json_valid(later.payload) THEN
                json_extract(later.payload, '$._tag') = 'ProviderAccountChanged'
                OR (
                  json_extract(later.payload, '$._tag') IN ('InputAccepted', 'InputWithdrawn')
                  AND json_extract(later.payload, '$.inputId') = json_extract(queued.payload, '$.inputId')
                )
              END
          )
      ))
    LIMIT 1
  `

  return rows.length > 0
})

export const continuableWaits = (database: string) => {
  let prepared = false

  const prepare = ThreadStore.pipe(
    Effect.provide(ThreadStore.sqlite(database)),
    Effect.andThen(
      Effect.sync(() => {
        prepared = true
      }),
    ),
  )

  return Effect.suspend(() => (prepared ? Effect.void : prepare)).pipe(
    Effect.andThen(readWaits),
    Effect.provide(threadDatabaseReader(database)),
    Effect.provideService(ReaderPriority, 'Maintenance'),
  )
}

const watchWaits = <E>(
  read: Effect.Effect<boolean, E>,
  changes: Pick<ThreadChanges, 'subscribeWorkspace'>,
) =>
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

        return yield* read
      }).pipe(
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning('Could not read the waits that keep the machine awake.', { error }),
            undefined,
          ),
        ),
      )
    },
  )

export const activeWork = <E>(
  working: Stream.Stream<boolean>,
  waits: Effect.Effect<boolean, E>,
  changes: Pick<ThreadChanges, 'subscribeWorkspace'>,
): Stream.Stream<boolean> =>
  working.pipe(
    Stream.switchMap((busy) => (busy ? Stream.make(true) : watchWaits(waits, changes))),
    Stream.changes,
  )
