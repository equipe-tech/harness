import { Context, Deferred, Effect } from 'effect'
import { LockTimeoutError, SqlError } from 'effect/sql/SqlError'

const priorities = ['Command', 'Thread', 'Workspace', 'Tasks', 'Maintenance'] as const

type Priority = (typeof priorities)[number]

export const ReaderPriority = Context.Reference<Priority>('harness/ReaderPriority', {
  defaultValue: () => 'Thread',
})

type Waiter = {
  readonly ticket: number
  readonly ready: Deferred.Deferred<void>
}

const maxWaiting = 64
const maxBypasses = 7

export const makeReaderAdmission = (capacity: number) => {
  const queues = priorities.map((priority) => ({ priority, line: new Set<Waiter>() }))
  let available = capacity
  let ticket = 0
  let bypasses = 0

  const release = Effect.sync(() => {
    const heads = queues.flatMap(({ line }) => {
      const waiter = line.values().next().value

      return waiter ? [{ waiter, line }] : []
    })

    const [preferred] = heads

    if (!preferred) {
      bypasses = 0

      available++

      return
    }

    const oldest = heads.reduce((left, right) =>
      left.waiter.ticket < right.waiter.ticket ? left : right,
    )

    const next = bypasses < maxBypasses ? preferred : oldest

    bypasses = next === oldest ? 0 : bypasses + 1

    next.line.delete(next.waiter)

    Deferred.doneUnsafe(next.waiter.ready, Effect.void)
  })

  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      if (available > 0) {
        available--
      } else {
        const priority = yield* ReaderPriority
        const queue = queues.find((entry) => entry.priority === priority)

        if (!queue || queue.line.size >= maxWaiting) {
          return yield* new SqlError({
            reason: new LockTimeoutError({
              cause: 'Database reader queue full',
              operation: 'acquire',
            }),
          })
        }

        const waiter = { ticket: ticket++, ready: Deferred.makeUnsafe<void>() }

        queue.line.add(waiter)

        yield* restore(Deferred.await(waiter.ready)).pipe(
          Effect.onInterrupt(() => (queue.line.delete(waiter) ? Effect.void : release)),
          Effect.withSpan(
            'database.reader.wait',
            {
              attributes: { priority, depth: queue.line.size },
            },
            { captureStackTrace: false },
          ),
        )
      }

      yield* Effect.addFinalizer(() => release)
    }),
  )
}
