import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Clock, Effect, Exit } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import type {
  AppendInput,
  AppendReceipt,
  AppendSettlement,
  CommittedRow,
} from './database-protocol.ts'
import { WriterOperation } from './database-statements.ts'
import { lastSequence } from './history-retention.ts'
import { makeHistoryViews } from './history-views.ts'
import { readCommittedEvents, readHistoryRows } from './saved-thread-history.ts'

export type ResidentHistory = Effect.Success<ReturnType<typeof makeResidentHistory>>

const unrelated = new Set<typeof WriterOperation.Service>([
  'Checkpoint',
  'QuotaRead',
  'Observation',
  'Room',
])

const materializeCommitted = (
  sourceEvents: ReadonlyArray<ThreadEventData>,
  receipts: ReadonlyArray<AppendReceipt>,
  committed: ReadonlyArray<CommittedRow>,
) => {
  const entries: Array<{
    readonly event: ThreadEvent
    readonly characters: number
    readonly output_zstd?: Uint8Array | null
  }> = []

  for (const [index, row] of committed.entries()) {
    const receipt = receipts[index]
    const data = receipt?.cell?._tag === 'Ended' ? receipt.cell.event : sourceEvents[index]

    if (!receipt || !data) {
      return undefined
    }

    entries.push({
      event: { ...data, sequence: receipt.sequence, recordedAt: receipt.recordedAt },
      characters: row.characters,
      ...(row.output_zstd !== undefined && { output_zstd: row.output_zstd }),
    })
  }

  return entries
}

const opensBackgroundWait = (events: ReadonlyArray<ThreadEventData>) =>
  events.some(
    (event) => event._tag === 'CommandSessionOpened' && event.background?.completion === 'resume',
  )

const emptyWaitsLimit = 1024

export const makeResidentHistory = Effect.fnUntraced(function* (capacity: number) {
  const histories = makeHistoryViews(capacity)
  const inFlight = new Map<ThreadId, number>()
  const loading = new Map<ThreadId, { readers: number }>()
  const emptyWaits = new Set<ThreadId>()
  let waitsGeneration = 0
  let stateGeneration = 0
  let coverage = { verified: false }
  let writers = 0
  let closed = false

  const reset = (keepPrefix = false) => {
    coverage = { verified: false }

    if (keepPrefix) {
      histories.requireValidation()
    } else {
      emptyWaits.clear()

      waitsGeneration++

      stateGeneration++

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

  const readCommitted = Effect.fnUntraced(function* (
    sourceEvents: ReadonlyArray<ThreadEventData>,
    receipts: ReadonlyArray<AppendReceipt>,
    committed: ReadonlyArray<CommittedRow>,
    after: number,
  ) {
    const entries = materializeCommitted(sourceEvents, receipts, committed)

    if (!entries) {
      return undefined
    }

    return yield* readCommittedEvents(entries, after, histories.textAllowance(committed))
  })

  const decodeSettlement = Effect.fnUntraced(function* (
    sourceEvents: ReadonlyArray<ThreadEventData>,
    result: Extract<AppendSettlement, { readonly _tag: 'Committed' }>,
    after: number,
  ) {
    const { committed, rows, receipts } = result

    if (
      committed &&
      committed.length === receipts.length &&
      receipts.every((receipt, index) => receipt.sequence === after + index + 1)
    ) {
      return yield* readCommitted(sourceEvents, receipts, committed, after)
    }

    if (
      !rows ||
      rows.length !== receipts.length ||
      rows.some((row, index) => row.sequence !== after + index + 1)
    ) {
      return undefined
    }

    return yield* readHistoryRows(rows, after, histories.textAllowance(rows))
  })

  const advance = Effect.fnUntraced(function* (
    id: ThreadId,
    sourceEvents: ReadonlyArray<ThreadEventData>,
    result: AppendSettlement,
  ) {
    if (result._tag === 'Superseded') {
      return
    }

    const held = histories.peek(id)

    if (!held) {
      return
    }

    const added = yield* decodeSettlement(sourceEvents, result, lastSequence(held))

    if (!added) {
      invalidate(id)

      return
    }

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
    input: AppendInput,
    submit: (input: AppendInput, returnRows: boolean) => Effect.Effect<AppendSettlement, SqlError>,
  ) => {
    const id = input.threadId

    return Effect.acquireUseRelease(
      Effect.sync(() => {
        loading.delete(id)

        if (opensBackgroundWait(input.events)) {
          emptyWaits.delete(id)

          waitsGeneration++
        }

        inFlight.set(id, (inFlight.get(id) ?? 0) + 1)

        return histories.peek(id) !== undefined
      }),
      (returnRows) =>
        Effect.suspend(() => {
          const sent = returnRows ? { ...input, events: structuredClone(input.events) } : input

          return submit(sent, returnRows).pipe(
            Effect.tap((result) =>
              result._tag === 'Superseded'
                ? Effect.sync(() => {
                    emptyWaits.delete(id)

                    waitsGeneration++
                  })
                : advance(id, sent.events, result).pipe(
                    Effect.catch(() => Effect.sync(() => invalidate(id))),
                  ),
            ),
          )
        }),
      (_, exit) =>
        Effect.sync(() => {
          const remaining = (inFlight.get(id) ?? 1) - 1

          if (remaining > 0) {
            inFlight.set(id, remaining)
          } else {
            inFlight.delete(id)
          }

          if (Exit.isFailure(exit)) {
            emptyWaits.delete(id)

            waitsGeneration++

            invalidate(id)
          }
        }),
    )
  }

  const readWaits = <A, E>(
    id: ThreadId,
    read: () => Effect.Effect<ReadonlyArray<A>, E>,
  ): Effect.Effect<ReadonlyArray<A>, E> =>
    Effect.suspend(() => {
      if (idle(id) && emptyWaits.has(id)) {
        emptyWaits.delete(id)

        emptyWaits.add(id)

        return Effect.succeed<ReadonlyArray<A>>([])
      }

      const startGeneration = waitsGeneration
      const track = idle(id)

      return Effect.tap(read(), (rows) =>
        Effect.sync(() => {
          if (track && rows.length === 0 && idle(id) && waitsGeneration === startGeneration) {
            if (!emptyWaits.has(id) && emptyWaits.size >= emptyWaitsLimit) {
              const oldest = emptyWaits.values().next().value

              if (oldest !== undefined) {
                emptyWaits.delete(oldest)
              }
            }

            emptyWaits.delete(id)

            emptyWaits.add(id)
          }
        }),
      )
    })

  return {
    histories,
    coverage: () => (writers === 0 && !closed ? coverage : undefined),
    stateGeneration: () => (writers === 0 && !closed ? stateGeneration : undefined),
    activity: { checkout, retiring: suspendReads },
    load,
    append,
    readWaits,
    peek: (id: ThreadId) => (idle(id) ? histories.peek(id) : undefined),
  }
})
