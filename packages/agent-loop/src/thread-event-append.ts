import type { RunId, ThreadId } from '@harness/contracts/ids'
import { historyWriteSpan } from '@harness/contracts/server-trace'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Array as Arr, Effect, Option } from 'effect'
import type { SqlClient } from 'effect/sql'

import { activeRunSql } from './active-run-query.ts'
import type { AppendInput } from './database-protocol.ts'
import { eventWriter } from './event-writer.ts'
import { saveOutput } from './retained-output.ts'
import type { RetainedOutput } from './retained-output.ts'
import type { serverDatabase } from './thread-database.ts'
import { ThreadStoreError } from './thread-store-error.ts'

export const appendError = (cause: unknown) => new ThreadStoreError({ operation: 'append', cause })

type Writer = NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>['writer']

export const threadEventAppend = (reader: SqlClient.SqlClient, writer: Writer | undefined) => {
  const sql = writer?.sql ?? reader
  const write = eventWriter(sql)

  const active = (threadId: ThreadId, runId: RunId, connection = sql) =>
    Effect.map(connection.unsafe(activeRunSql, [threadId, runId]), (rows) => rows.length === 1)

  const inline = (input: AppendInput) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const { threadId, events, ifActive, lastOutput } = input

        if (ifActive !== undefined && !(yield* active(threadId, ifActive))) {
          return []
        }

        const saved = yield* Effect.forEach(events, (event) => write(threadId, event))

        if (lastOutput) {
          yield* saveOutput(sql, threadId, Arr.getUnsafe(saved, saved.length - 1), lastOutput)
        }

        if (writer) {
          yield* sql.afterCommit(
            Effect.sync(() =>
              writer.append.committed?.(input, { _tag: 'Committed', receipts: saved }),
            ),
          )
        }

        return saved
      }),
    )

  const append = (input: AppendInput) => {
    if (!writer) {
      return inline(input)
    }

    const queued = writer
      .append(input)
      .pipe(
        Effect.map((saved) =>
          saved.map((receipt, index) => ({ ...Arr.getUnsafe(input.events, index), ...receipt })),
        ),
      )

    return input.ifActive === undefined
      ? queued
      : Effect.flatMap(Effect.serviceOption(sql.transactionService), (transaction) =>
          Option.isSome(transaction) ? inline(input) : queued,
        )
  }

  const commit = (
    threadId: ThreadId,
    events: ReadonlyArray<ThreadEventData>,
    lastOutput?: RetainedOutput,
    ifActive?: RunId,
  ) => {
    if (events.length === 0) {
      return Effect.succeed([])
    }

    return append({
      threadId,
      events,
      lastOutput,
      ...(ifActive !== undefined && { ifActive }),
    }).pipe(
      Effect.mapError(appendError),
      Effect.withSpan(historyWriteSpan, {
        attributes: { threadId, eventCount: events.length },
      }),
    )
  }

  return {
    commit,
    isRunActive: (id: ThreadId, runId: RunId) =>
      Effect.gen(function* () {
        const inTransaction =
          writer &&
          (Option.isSome(yield* Effect.serviceOption(sql.transactionService)) ||
            Option.isSome(yield* Effect.serviceOption(reader.transactionService)))

        return yield* active(id, runId, inTransaction ? sql : reader)
      }).pipe(Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause }))),
  }
}
