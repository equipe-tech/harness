import { Effect, Exit } from 'effect'
import type { Scope } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { deserializeSqlError, lostWorkerError } from './database-protocol.ts'
import type {
  ThreadAdmissionRead,
  ThreadAdmissionResult,
  ThreadAdmissionRows,
} from './database-protocol.ts'
import { makeQueuedCheckout } from './queued-database-checkout.ts'
import { ReaderPriority, ThreadReadPolicy } from './reader-admission.ts'

type Reader = {
  readonly admitThreads: (
    group: ReadonlyArray<ThreadAdmissionRead>,
  ) => Effect.Effect<ReadonlyArray<ThreadAdmissionResult>, SqlError>
}

type Admitted = ThreadAdmissionRows | undefined

const settle = (result: ThreadAdmissionResult | undefined): Exit.Exit<Admitted, SqlError> => {
  if (result?._tag === 'Admitted') {
    return Exit.succeed(result.rows)
  }

  if (result?._tag === 'Stale') {
    return Exit.succeed(undefined)
  }

  return Exit.fail(result ? deserializeSqlError(result.error) : lostWorkerError())
}

const dispatch = (reader: Reader, group: ReadonlyArray<ThreadAdmissionRead>) =>
  Effect.map(
    reader.admitThreads(group),
    (results) => new Map(group.map((request, index) => [request, settle(results[index])])),
  )

export const makeQueuedThreadAdmission = (
  lease: Effect.Effect<Reader, SqlError, Scope.Scope>,
  scope: Scope.Scope,
  idle: Effect.Effect<boolean>,
) => {
  const { submit } = makeQueuedCheckout(lease, scope, dispatch)

  return Effect.fnUntraced(function* (request: ThreadAdmissionRead) {
    if (yield* idle) {
      const [result] = yield* Effect.scoped(
        Effect.flatMap(lease, (reader) => reader.admitThreads([request])),
      )

      return yield* settle(result)
    }

    const priority = yield* ReaderPriority
    const policy = priority === 'Thread' ? (yield* ThreadReadPolicy)() : 'Reject'

    return yield* submit(`${priority}:${policy}`, request)
  })
}
