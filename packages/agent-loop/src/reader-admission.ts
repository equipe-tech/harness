import { Context, Deferred, Effect, Semaphore } from 'effect'
import { LockTimeoutError, SqlError } from 'effect/sql/SqlError'

const priorities = ['Cancel', 'Command', 'Thread', 'Workspace', 'Tasks', 'Maintenance'] as const

type Priority = (typeof priorities)[number]

export const ReaderPriority = Context.Reference<Priority>('harness/ReaderPriority', {
  defaultValue: () => 'Thread',
})

export const ThreadReadPolicy = Context.Reference<() => 'Command' | 'Wait' | 'Reject'>(
  'harness/ThreadReadPolicy',
  { defaultValue: () => () => 'Reject' },
)

type Waiter = {
  readonly ticket: number
  readonly ready: Deferred.Deferred<void>
}

const maxWaiting = 64
const maxBypasses = 7

const makeLine = (priority: Priority) => {
  const line = new Set<Waiter>()
  const next = Semaphore.makeUnsafe(1)
  let space: Deferred.Deferred<void> | undefined

  const waitForSpace = next
    .withPermit(
      Effect.suspend(() => {
        if (line.size < maxWaiting) {
          return Effect.void
        }

        space ??= Deferred.makeUnsafe<void>()

        return Deferred.await(space)
      }),
    )
    .pipe(
      Effect.withSpan(
        'database.reader.pressure',
        { attributes: { priority } },
        { captureStackTrace: false },
      ),
    )

  const remove = (waiter: Waiter) => {
    if (!line.delete(waiter)) {
      return false
    }

    if (space) {
      const ready = space

      space = undefined

      Deferred.doneUnsafe(ready, Effect.void)
    }

    return true
  }

  return { priority, line, waitForSpace, remove }
}

export const makeReaderAdmission = (capacity: number) => {
  const queues = priorities.map(makeLine)
  let available = capacity
  let ticket = 0
  let bypasses = 0

  const release = Effect.sync(() => {
    const heads = queues.flatMap(({ line, remove }) => {
      const waiter = line.values().next().value

      return waiter ? [{ waiter, remove }] : []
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

    next.remove(next.waiter)

    Deferred.doneUnsafe(next.waiter.ready, Effect.void)
  })

  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const requested = yield* ReaderPriority
      const policy = requested === 'Thread' ? (yield* ThreadReadPolicy)() : 'Reject'
      const priority = policy === 'Command' ? 'Command' : requested
      const queue = queues.find((entry) => entry.priority === priority)

      while (queue && queue.line.size >= maxWaiting && policy !== 'Reject') {
        yield* restore(queue.waitForSpace)
      }

      if (available > 0) {
        available--
      } else {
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
          Effect.onInterrupt(() => (queue.remove(waiter) ? Effect.void : release)),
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
