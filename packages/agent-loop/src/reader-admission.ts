import { Context, Deferred, Effect } from 'effect'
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
  const owners = new Map<Waiter, Deferred.Deferred<void>>()

  const wait = (waiter: Waiter) =>
    Deferred.await(waiter.ready).pipe(
      Effect.withSpan(
        'database.reader.wait',
        { attributes: { priority, depth: line.size } },
        { captureStackTrace: false },
      ),
    )

  const enqueue = (waiter: Waiter) => {
    if (line.size < maxWaiting) {
      line.add(waiter)

      return wait(waiter)
    }

    const admitted = Deferred.makeUnsafe<void>()

    owners.set(waiter, admitted)

    return Deferred.await(admitted).pipe(
      Effect.withSpan(
        'database.reader.pressure',
        { attributes: { priority } },
        { captureStackTrace: false },
      ),
      Effect.andThen(() => wait(waiter)),
    )
  }

  const remove = (waiter: Waiter) => {
    if (!line.delete(waiter)) {
      return owners.delete(waiter)
    }

    const first = owners.entries().next().value

    if (first) {
      const [owner, admitted] = first

      owners.delete(owner)

      line.add(owner)

      Deferred.doneUnsafe(admitted, Effect.void)
    }

    return true
  }

  return { priority, line, enqueue, remove }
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

      if (available > 0) {
        available--
      } else {
        if (!queue || (queue.line.size >= maxWaiting && policy === 'Reject')) {
          return yield* new SqlError({
            reason: new LockTimeoutError({
              cause: 'Database reader queue full',
              operation: 'acquire',
            }),
          })
        }

        const waiter = { ticket: ticket++, ready: Deferred.makeUnsafe<void>() }

        yield* restore(queue.enqueue(waiter)).pipe(
          Effect.onInterrupt(() => (queue.remove(waiter) ? Effect.void : release)),
        )
      }

      yield* Effect.addFinalizer(() => release)
    }),
  )
}
