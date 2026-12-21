import type { serverDatabase } from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Function, Stream, SubscriptionRef } from 'effect'

type Database = NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>

export type ExecutionActivity = {
  readonly running: ReadonlySet<ThreadId>
  readonly revision: number
}

const activity = Function.memoize((_database: Database) => ({
  running: new Set<ThreadId>(),
  revision: 0,
}))

export const executionActivity = (database: Database): ExecutionActivity => activity(database)

export const captureOwnership = (current: ExecutionActivity | undefined) => {
  const revision = current?.revision

  return (id: ThreadId) =>
    current !== undefined && current.revision === revision && current.running.has(id)
}

export const makeExecutionCount = (database: Database | undefined) =>
  Effect.gen(function* () {
    const executions = yield* SubscriptionRef.make(0)
    const current = database && activity(database)

    const counted =
      (id: ThreadId) =>
      <A, E, R>(execution: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          SubscriptionRef.update(executions, (count) => count + 1),
          () => {
            if (current) {
              current.running.add(id)

              current.revision++
            }

            return execution
          },
          () => {
            if (current) {
              current.running.delete(id)

              current.revision++
            }

            return SubscriptionRef.update(executions, (count) => count - 1)
          },
        )

    return {
      counted,
      activeRuns: SubscriptionRef.get(executions),
      working: SubscriptionRef.changes(executions).pipe(
        Stream.map((count) => count > 0),
        Stream.changes,
      ),
    }
  })
