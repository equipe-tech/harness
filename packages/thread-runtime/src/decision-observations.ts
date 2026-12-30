import type { ThreadId } from '@harness/contracts/ids'
import type { ObserverOutcome, SuggestionReview } from '@harness/contracts/observer-report'
import type { ModelUsage } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export type Observation = {
  readonly id: string
  readonly thread: ThreadId
  readonly project: string
  readonly model: string
  readonly thinking: string
  readonly outcome: ObserverOutcome
  readonly askedAt: number
  readonly at: number
  readonly duration: number
  readonly usage: ModelUsage | null
}

export const migrateObservations = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`CREATE TABLE IF NOT EXISTS decision_observations (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    thread_id TEXT, project TEXT NOT NULL,
    model TEXT NOT NULL, thinking TEXT NOT NULL, outcome TEXT NOT NULL, review TEXT,
    asked_at INTEGER NOT NULL, at INTEGER NOT NULL, duration INTEGER NOT NULL,
    input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, cache_write_hour INTEGER
  )`

  yield* sql`CREATE INDEX IF NOT EXISTS decision_observations_thread
    ON decision_observations(thread_id) WHERE thread_id IS NOT NULL`

  yield* sql`CREATE TRIGGER IF NOT EXISTS detach_observations AFTER DELETE ON threads
    BEGIN
      UPDATE decision_observations SET thread_id=NULL WHERE thread_id=OLD.id;
    END`
})

const unmeasured = {
  input: null,
  output: null,
  cacheRead: null,
  cacheWrite: null,
  cacheWriteOneHour: null,
}

export const saveObservation = (sql: SqlClient.SqlClient, entry: Observation) => {
  const { input, output, cacheRead, cacheWrite, cacheWriteOneHour = 0 } = entry.usage ?? unmeasured

  return sql`INSERT INTO decision_observations
      (id,thread_id,project,model,thinking,outcome,asked_at,at,duration,
        input,output,cache_read,cache_write,cache_write_hour)
    VALUES (${entry.id},(SELECT id FROM threads WHERE id=${entry.thread}),${entry.project},${entry.model},${entry.thinking},
      ${entry.outcome},${entry.askedAt},${entry.at},${entry.duration},
      ${input},${output},${cacheRead},${cacheWrite},${cacheWriteOneHour})`
}

export const reviewSuggestions = (
  sql: SqlClient.SqlClient,
  ids: ReadonlyArray<string>,
  review: SuggestionReview,
) =>
  sql`UPDATE decision_observations SET review=${review}
    WHERE id IN ${sql.in(ids)} AND outcome='Suggested' AND review IS NULL`

export const closeSuggestions = (sql: SqlClient.SqlClient) =>
  sql`UPDATE decision_observations SET review='Unanswered'
    WHERE outcome='Suggested' AND review IS NULL`
