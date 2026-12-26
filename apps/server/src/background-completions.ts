import { savedWaits } from '@harness/agent-loop/background-waits'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SavedThread, ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import type { CommandSessions } from '@harness/tools/command-sessions'
import { Effect, Option, Queue, Schedule } from 'effect'
import { SqlClient } from 'effect/sql'

import { completionBatch } from './completion-batch.ts'
import { storedThread } from './thread-attempt.ts'
import type { ThreadChanges } from './thread-changes.ts'

type Commands = CommandSessions['Service']['background']

type Delivery = {
  readonly authority: ThreadAuthority
  readonly owned: (id: ThreadId) => boolean
  readonly submit: (request: SubmitThreadInput) => Effect.Effect<unknown, WorkspaceError>
  readonly changes: ThreadChanges
}

export const makeBackgroundCompletions = (
  database: string,
  commands: Commands,
  delivery: Delivery,
) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<ThreadId>()
    const pending = commands.exits
    const queued = new Set<ThreadId>()
    const delivering = new Set<ThreadId>()
    const recovering = new Set<ThreadId>()
    const unsettled = (id: ThreadId) => pending.has(id) || recovering.has(id)

    const access = Effect.provide([ThreadStore.sqlite(database), threadDatabaseWriter(database)])

    const wake = (id: ThreadId) => {
      if (unsettled(id) && !queued.has(id) && !delivery.owned(id)) {
        queued.add(id)

        if (!delivering.has(id)) {
          Queue.offerUnsafe(queue, id)
        }
      }
    }

    const detach = commands.trackExits(wake)

    yield* Effect.addFinalizer(() => Effect.sync(detach))

    const saveBatch = Effect.fnUntraced(function* (
      id: ThreadId,
      thread: Pick<SavedThread, 'coordinator'>,
    ) {
      const waits = savedWaits(yield* SqlClient.SqlClient)
      const store = yield* ThreadStore
      const events = yield* store.read(id)

      if (delivery.owned(id)) {
        return undefined
      }

      const { batch, done, released, inputId, held } = completionBatch({
        id,
        commands,
        exits: pending.get(id) ?? new Map<number, never>(),
        waits: yield* waits.read(id),
        events,
        coordinator: thread.coordinator === null,
      })

      yield* waits.release(id, released)

      if (batch.length > 0) {
        yield* store.appendBatch(id, batch)
      }

      if (batch.length > 0 || released.length > 0) {
        delivery.changes.publish(id, 'Durable')
      }

      commands.delivered(id, done)

      if (!held) {
        recovering.delete(id)
      }

      return inputId
    }, access)

    const commit = Effect.fnUntraced(function* (id: ThreadId) {
      const thread = yield* storedThread(database, id)

      if (Option.isSome(thread) && thread.value.archivedAt === null) {
        return yield* saveBatch(id, thread.value)
      }

      commands.delivered(id, Array.from(pending.get(id)?.keys() ?? []))

      recovering.delete(id)

      return undefined
    })

    const abandon = (id: ThreadId, inputId: InputId) =>
      Effect.gen(function* () {
        yield* savedWaits(yield* SqlClient.SqlClient).abandon(id, inputId)

        recovering.delete(id)

        delivery.changes.publish(id, 'Durable')
      }).pipe(access)

    const backoff = Schedule.min([
      Schedule.exponential('100 millis'),
      Schedule.spaced('30 seconds'),
    ])

    const deliver = Effect.fnUntraced(function* (id: ThreadId) {
      queued.delete(id)

      if (delivery.owned(id) || !unsettled(id)) {
        return
      }

      const inputId = yield* delivery.authority.withOwnership(id, () => commit(id))

      if (inputId !== undefined) {
        yield* delivery.submit({ id, inputId, text: '', continuation: true }).pipe(
          Effect.retry({
            while: ({ reason }) => reason === 'Busy' || reason === 'Unavailable',
            schedule: backoff,
          }),
          Effect.catch(({ reason }) =>
            Effect.logWarning('Background follow-up was not accepted.', { id, reason }).pipe(
              Effect.andThen(abandon(id, inputId)),
            ),
          ),
        )
      }
    })

    yield* Effect.gen(function* () {
      const id = yield* Queue.take(queue)

      delivering.add(id)

      yield* deliver(id).pipe(
        Effect.tapError((error) =>
          Effect.logWarning('Could not deliver a background command result.', {
            id,
            reason: error._tag,
          }),
        ),
        Effect.retry(backoff),
        Effect.ensuring(
          Effect.sync(() => {
            delivering.delete(id)

            if (queued.delete(id)) {
              wake(id)
            }
          }),
        ),
        Effect.forkScoped,
      )
    }).pipe(Effect.forever, Effect.forkScoped({ startImmediately: true }))

    const recover = (id: ThreadId) => {
      recovering.add(id)

      wake(id)
    }

    const recoverSaved = Effect.gen(function* () {
      yield* ThreadStore

      for (const { id } of yield* savedWaits(yield* SqlClient.SqlClient).threads) {
        recover(id)
      }
    })

    yield* recoverSaved.pipe(
      access,
      Effect.tapError((error) =>
        Effect.logWarning('Could not read the saved background waits.', { reason: error._tag }),
      ),
      Effect.retry(backoff),
      Effect.forkScoped,
    )

    return { wake, recover }
  })
