import { join } from 'node:path'

import type { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import { inspectAllocation, lostLink } from './task-allocation.ts'
import { failureText } from './task-snapshot.ts'

type Catalog = ThreadCatalog['Service']

export type TaskWorktree = NonNullable<Effect.Success<ReturnType<Catalog['taskWorktrees']['find']>>>

type Call = {
  readonly worker: ThreadId
  readonly runId: RunId
  readonly toolCallId: ToolCallId
}

const startAttempts = 3

const callKey = ({ worker, runId, toolCallId }: Call) => JSON.stringify([worker, runId, toolCallId])

const retryAdvice = Effect.fnUntraced(function* (row: TaskWorktree) {
  if (yield* lostLink(row)) {
    return `The directory ${row.path} holds the worker's files. Move it aside first, then call message_worker to try again.`
  }

  return (yield* inspectAllocation(row)) === 'Foreign'
    ? `Move what is at ${row.path} aside first, then call message_worker to try again.`
    : 'Call message_worker to try again.'
})

export const makeTaskStarts = (catalog: Catalog) => {
  const attempts = new Map<string, number>()

  const misplaced = Effect.fnUntraced(function* (row: TaskWorktree) {
    const thread = Option.getOrUndefined(yield* catalog.find(row.worker))
    const cwd = join(row.path, row.prefix)

    return thread === undefined || thread.cwd === cwd
      ? undefined
      : `Worker ${row.worker} could not start. Its thread is saved with the directory ${thread.cwd}, not its worktree ${cwd}, so it would work outside its worktree. An older Harness build can cause this. Check ${thread.cwd} for changes that it made, and delegate the task to a new worker.`
  })

  const failure = Effect.fnUntraced(function* (row: TaskWorktree, call: Call) {
    const recorded = row.failedCall === callKey(call) ? (row.failure ?? undefined) : undefined

    return (yield* misplaced(row)) ?? recorded
  })

  const start = <E, R>(row: TaskWorktree, call: Call, steps: Effect.Effect<void, E, R>) => {
    const key = callKey(call)

    const bounded = steps.pipe(
      Effect.tap(() => Effect.sync(() => attempts.delete(key))),
      Effect.as(true),
      Effect.catch((error) =>
        Effect.gen(function* () {
          const attempt = (attempts.get(key) ?? 0) + 1

          attempts.set(key, attempt)

          if (attempt < startAttempts) {
            return yield* Effect.fail(error)
          }

          yield* catalog.taskWorktrees.setFailure(
            row.worker,
            key,
            `Worker ${row.worker} could not start. Harness could not prepare its worktree in ${startAttempts} attempts: ${failureText(error)}\n${yield* retryAdvice(row)}`,
          )

          return false
        }),
      ),
    )

    return Effect.flatMap(failure(row, call), (failed) =>
      failed === undefined ? bounded : Effect.succeed(false),
    )
  }

  return { failure, start }
}
