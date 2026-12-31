import { Context, Effect, Exit, Stream } from 'effect'
import type { Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import type { SqlConnection } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { deserializeSqlError, lostWorkerError } from './database-protocol.ts'
import type { Lookup, LookupResult } from './database-protocol.ts'
import { makeQueuedCheckout } from './queued-database-checkout.ts'
import { ReaderPriority, ThreadReadPolicy } from './reader-admission.ts'

type Rows = ReadonlyArray<object>

type Reader = {
  readonly connection: SqlConnection.Connection
  readonly lookup: (
    group: ReadonlyArray<Lookup>,
  ) => Effect.Effect<ReadonlyArray<LookupResult>, SqlError>
}

const LookupBatching = Context.Reference<boolean>('harness/LookupBatching', {
  defaultValue: () => false,
})

export const WriterOperation = Context.Reference<
  'SQL' | 'Checkpoint' | 'QuotaRead' | 'QuotaUpdate' | 'Observation' | 'Room'
>('@harness/agent-loop/WriterOperation', { defaultValue: () => 'SQL' })

export const batchThreadLookup = Effect.provideService(LookupBatching, true)

export const statementConnection = (
  rows: (text: string, params: ReadonlyArray<unknown>) => Effect.Effect<Rows, SqlError>,
  values: SqlConnection.Connection['executeValues'],
): SqlConnection.Connection => {
  const execute: SqlConnection.Connection['execute'] = (text, params, transformRows) =>
    transformRows ? Effect.map(rows(text, params), transformRows) : rows(text, params)

  return {
    execute,
    executeRaw: rows,
    executeValues: values,
    executeValuesUnprepared: values,
    executeUnprepared: execute,
    executeStream: () => Stream.die('SQLite streaming is not supported'),
  }
}

const dispatch = Effect.fnUntraced(function* (reader: Reader, group: ReadonlyArray<Lookup>) {
  const results = yield* reader.lookup(group)

  const replies = new Map<Lookup, Exit.Exit<Rows, SqlError>>()

  for (const [index, request] of group.entries()) {
    const result = results[index]

    if (result?._tag === 'Rows') {
      replies.set(request, Exit.succeed(result.value))
    } else {
      const error = result ? deserializeSqlError(result.error) : lostWorkerError()

      replies.set(request, Exit.fail(error))
    }
  }

  return replies
})

export const makeLookupBorrower = (
  lease: Effect.Effect<Reader, SqlError, Scope.Scope>,
  scope: Scope.Scope,
  idle: Effect.Effect<boolean>,
): SqlConnection.Borrower => {
  const { submit } = makeQueuedCheckout(lease, scope, dispatch)

  const borrow: SqlConnection.Borrower = (use) =>
    Effect.scoped(Effect.flatMap(lease, (worker) => use(worker.connection)))

  const rows = Effect.fnUntraced(function* (text: string, params: ReadonlyArray<unknown>) {
    const priority = yield* ReaderPriority
    const policy = priority === 'Thread' ? (yield* ThreadReadPolicy)() : 'Reject'
    const safeIntegers = yield* SqlClient.SafeIntegers

    const queue =
      typeof priority === 'object' ? `Spare:${priority.reserveLastUntil}` : `${priority}:${policy}`

    return yield* submit(queue, { text, params, safeIntegers })
  })

  const connection = statementConnection(rows, (text, params) =>
    borrow((worker) => worker.executeValues(text, params)),
  )

  return (use) =>
    Effect.gen(function* () {
      if (!(yield* LookupBatching) || (yield* idle)) {
        return yield* borrow(use)
      }

      return yield* use(connection)
    })
}
