import { ReaderPriority, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import type { LifecycleRequest, ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import { Clock, Context, Effect, Latch, Layer, Schedule } from 'effect'
import { SqlClient } from 'effect/sql'

import { makeCompletionPolicies } from './completion-policy.ts'
import { wakeInterrupted } from './interrupted-snoozes.ts'
import { maintenanceJob } from './lifecycle-maintenance.ts'
import { PullRequests } from './pull-requests.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { ThreadExecution } from './thread-execution.ts'

const denied = Effect.fail(new WorkspaceError({ reason: 'ReadOnly' }))
const disabled = { inactivityDays: null, merged: false, suggestClosed: false }

const nextDeadline = (database: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const [row] = yield* sql<{ readonly deadline: number | null }>`
      SELECT MIN(json_extract(t.lifecycle, '$.until')) AS deadline FROM threads t
      WHERE t.lifecycle IS NOT NULL AND t.coordinator IS NULL AND t.archived_at IS NULL AND t.read_only = 0
        AND CASE WHEN json_valid(t.lifecycle) THEN json_extract(t.lifecycle, '$.state') = 'Snoozed' END
        AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = t.id)
        AND NOT EXISTS (SELECT 1 FROM projects WHERE path = COALESCE(t.project,t.cwd) AND removed_at IS NOT NULL)
    `

    return row?.deadline ?? null
  }).pipe(
    Effect.provide(threadDatabaseReader(database)),
    Effect.provideService(ReaderPriority, 'Maintenance'),
  )

const publish = (changes: ThreadChanges) => (ids: ReadonlyArray<ThreadId>) =>
  Effect.sync(() => {
    for (const id of ids) {
      changes.publish(id, 'Interactive')
    }
  })

const watchDeadlines = (database: string, changes: ThreadChanges, signal: Latch.Latch) => {
  const store = makeThreadLifecycle(database)

  return Effect.gen(function* () {
    signal.closeUnsafe()

    const deadline = yield* nextDeadline(database)
    const now = yield* Clock.currentTimeMillis

    if (deadline !== null && deadline <= now) {
      yield* store.wakeDue().pipe(Effect.flatMap(publish(changes)))

      return
    }

    const wait = deadline === null ? 60_000 : Math.min(deadline - now, 60_000)

    yield* signal.await.pipe(Effect.timeoutOption(wait))
  }).pipe(
    maintenanceJob('Deadlines'),
    Effect.catch(() => Effect.sleep('30 seconds')),
    Effect.forever,
    Effect.forkScoped,
  )
}

export class ThreadLifecycleStore extends Context.Service<
  ThreadLifecycleStore,
  Pick<ReturnType<typeof makeCompletionPolicies>, 'get' | 'set' | 'preview'> & {
    readonly change: (request: LifecycleRequest) => Effect.Effect<ThreadLifecycle, WorkspaceError>
  }
>()('@harness/server/ThreadLifecycleStore') {
  static readonly readOnly = Layer.succeed(ThreadLifecycleStore, {
    get: (project) =>
      Effect.succeed({
        project,
        policy: project === null ? disabled : null,
        inherited: disabled,
        revision: '0',
      }),
    change: () => denied,
    set: () => denied,
    preview: () => denied,
  })

  static readonly layer = (database: string) =>
    Layer.effect(
      ThreadLifecycleStore,
      Effect.gen(function* () {
        const execution = yield* ThreadExecution
        const { changes } = execution
        const signal = yield* Latch.make()
        const store = makeThreadLifecycle(database)
        const policies = makeCompletionPolicies(database, execution, yield* PullRequests)

        yield* watchDeadlines(database, changes, signal)

        const maintain = (
          job: 'Interruptions' | 'Completion',
          work: Effect.Effect<ReadonlyArray<ThreadId>, unknown>,
          interval: '1 minute' | '5 minutes',
        ) =>
          work.pipe(
            Effect.flatMap(publish(changes)),
            maintenanceJob(job),
            Effect.ignore,
            Effect.repeat(Schedule.spaced(interval)),
            Effect.forkScoped,
          )

        yield* maintain('Interruptions', wakeInterrupted(database), '1 minute')

        yield* maintain('Completion', policies.sweep(), '5 minutes')

        return ThreadLifecycleStore.of({
          get: policies.get,
          set: policies.set,
          preview: policies.preview,
          change: (request) =>
            store.change(request).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  changes.publish(request.id, 'Interactive')

                  signal.openUnsafe()
                }),
              ),
            ),
        })
      }),
    )
}
