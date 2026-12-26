import type { ThreadId } from '@harness/contracts/ids'
import { Clock, Effect, Exit } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import type { AppendSettlement } from './database-protocol.ts'
import { WriterOperation } from './database-statements.ts'
import { lastSequence } from './history-retention.ts'
import { makeHistoryViews } from './history-views.ts'
import { readHistoryRows } from './saved-thread-history.ts'

export type ResidentHistory = Effect.Success<ReturnType<typeof makeResidentHistory>>

const unrelated = new Set<typeof WriterOperation.Service>([
  'Checkpoint',
  'QuotaRead',
  'Observation',
])

export const makeResidentHistory = Effect.fnUntraced(function* (capacity: number) {
  const histories = makeHistoryViews(capacity)
  const inFlight = new Map<ThreadId, number>()
  const loading = new Map<ThreadId, { readers: number }>()
  let coverage = { verified: false }
  let writers = 0
  let closed = false

  const reset = (keepPrefix = false) => {
    coverage = { verified: false }

    if (keepPrefix) {
      histories.requireValidation()
    } else {
      histories.clear()
    }

    loading.clear()
  }

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true

      reset()
    }),
  )

  const suspendReads = (keepPrefix = false) => {
    writers++

    reset(keepPrefix)

    return () => {
      reset(keepPrefix)

      writers--
    }
  }

  const checkout = Effect.flatMap(WriterOperation, (operation) => {
    if (unrelated.has(operation)) {
      return Effect.void
    }

    return Effect.acquireRelease(
      Effect.sync(() => suspendReads(operation === 'QuotaUpdate')),
      (release) => Effect.sync(release),
    )
  })

  const idle = (id: ThreadId) => !closed && writers === 0 && !inFlight.has(id)

  const load = <A, E>(id: ThreadId, request: (current: () => boolean) => Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        if (!idle(id)) {
          return
        }

        const reads = loading.get(id) ?? { readers: 0 }

        reads.readers++

        loading.set(id, reads)

        return reads
      }),
      (ticket) => request(() => ticket !== undefined && loading.get(id) === ticket),
      (ticket) =>
        Effect.sync(() => {
          if (ticket && loading.get(id) === ticket) {
            ticket.readers--

            if (!ticket.readers) {
              loading.delete(id)
            }
          }
        }),
    )

  const invalidate = (id: ThreadId) => {
    histories.forget(id)

    histories.releaseDetail(id)
  }

  const advance = Effect.fnUntraced(function* (id: ThreadId, result: AppendSettlement) {
    if (result._tag === 'Superseded') {
      return
    }

    const { rows, receipts } = result
    const held = histories.peek(id)

    if (!held) {
      return
    }

    const after = lastSequence(held)

    if (
      !rows ||
      rows.length !== receipts.length ||
      rows.some((row, index) => row.sequence !== after + index + 1)
    ) {
      invalidate(id)

      return
    }

    const added = yield* readHistoryRows(rows, after, histories.textAllowance(rows))
    const usedAt = yield* Clock.currentTimeMillis

    histories.expire(usedAt)

    if (
      histories.peek(id) !== held ||
      !histories.extend(id, held, added, usedAt, { inputId: undefined }, true)
    ) {
      invalidate(id)
    }
  })

  const append = (
    id: ThreadId,
    submit: (returnRows: boolean) => Effect.Effect<AppendSettlement, SqlError>,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        loading.delete(id)

        inFlight.set(id, (inFlight.get(id) ?? 0) + 1)

        return histories.peek(id) !== undefined
      }),
      (returnRows) =>
        submit(returnRows).pipe(
          Effect.tap((result) =>
            advance(id, result).pipe(Effect.catch(() => Effect.sync(() => invalidate(id)))),
          ),
        ),
      (_, exit) =>
        Effect.sync(() => {
          const remaining = (inFlight.get(id) ?? 1) - 1

          if (remaining > 0) {
            inFlight.set(id, remaining)
          } else {
            inFlight.delete(id)
          }

          if (Exit.isFailure(exit)) {
            invalidate(id)
          }
        }),
    )

  return {
    histories,
    coverage: () => (writers === 0 && !closed ? coverage : undefined),
    activity: { checkout, retiring: suspendReads },
    load,
    append,
    peek: (id: ThreadId) => (idle(id) ? histories.peek(id) : undefined),
  }
})
