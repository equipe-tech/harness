import { pendingRetry, retryBoundaries } from '@harness/agent-loop/response-retry'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import type { ContinuationClaim } from './continuation-claim.ts'
import { makeScheduledWakes } from './scheduled-wakes.ts'
import { savedEvents } from './thread-attempt.ts'
import { unavailable } from './workspace-unavailable.ts'

type Execution = {
  readonly busy: (id: ThreadId) => boolean
  readonly continuation: (
    id: ThreadId,
    claim: ContinuationClaim,
  ) => Effect.Effect<Deferred.Deferred<void, WorkspaceError>>
}

type RetryWake = {
  readonly id: ThreadId
  readonly runId: RunId
  readonly sequence: number
  readonly retryAt: number
}

const retryWake = (id: ThreadId, events: ReadonlyArray<ThreadEvent>): RetryWake | undefined => {
  const retry = pendingRetry(events)

  return retry && { id, runId: retry.runId, sequence: retry.sequence, retryAt: retry.retryAt }
}

const readRetryingThreads = (database: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const tag = sql`CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') END`

    return yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ id: ThreadId }),
      execute: () => sql`
        SELECT t.id FROM threads t
        WHERE t.archived_at IS NULL AND t.coordinator IS NULL AND (
          SELECT ${tag} FROM thread_events
          WHERE thread_id = t.id AND ${tag} IN ${sql.in(retryBoundaries)}
          ORDER BY sequence DESC LIMIT 1
        ) = 'ResponseRetryScheduled'
      `,
    })()
  }).pipe(Effect.provide(threadDatabaseReader(database)))

export const makeRunWakes = Effect.fnUntraced(function* (database: string, execution: Execution) {
  const wakes = yield* makeScheduledWakes

  const current = (wake: RetryWake) =>
    savedEvents(database, wake.id).pipe(
      Effect.mapError(unavailable),
      Effect.map((events) => retryWake(wake.id, events)?.sequence === wake.sequence),
    )

  const resume = Effect.fnUntraced(function* (wake: RetryWake) {
    if (!(yield* current(wake))) {
      return undefined
    }

    const acquire = Effect.filterOrFail(
      current(wake),
      (valid) => valid,
      () => new WorkspaceError({ reason: 'InvalidInput' }),
    )

    const started = yield* Effect.uninterruptible(
      Effect.suspend(() =>
        execution.busy(wake.id)
          ? Effect.fail(new WorkspaceError({ reason: 'Busy' }))
          : execution.continuation(wake.id, {
              runId: wake.runId,
              acquire: Effect.asVoid(acquire),
              progress: () => true,
            }),
      ),
    )

    yield* Deferred.await(started)

    return undefined
  })

  const arm = (id: ThreadId) =>
    Effect.gen(function* () {
      const wake = retryWake(id, yield* savedEvents(database, id))

      if (wake) {
        yield* wakes.arm(id, wake, {
          dueAt: ({ retryAt }) => retryAt,
          fire: resume,
          abandon: () => Effect.void,
          settled: Effect.void,
        })
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning('Could not restore a scheduled retry.', { id, error }),
      ),
    )

  yield* readRetryingThreads(database).pipe(
    Effect.flatMap(Effect.forEach(({ id }) => arm(id), { discard: true })),
    Effect.catch((error) => Effect.logWarning('Could not find scheduled retries.', { error })),
    Effect.forkScoped,
  )
})
