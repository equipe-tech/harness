import type { RunId, ThreadId } from '@harness/contracts/ids'
import { historyWriteSpan } from '@harness/contracts/server-trace'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Array as Arr, Cause, Deferred, Effect, Option, Tracer } from 'effect'
import type { Scope, Clock } from 'effect'

import type { CellValues } from './cell-values.ts'
import { lostWorkerError } from './database-protocol.ts'
import type { AppendInput, AppendResult, StagedWrite } from './database-protocol.ts'
import type { RetainedOutput } from './retained-output.ts'
import type { Confirmation } from './staged-commands.ts'
import type { stagedHistory } from './staged-history.ts'
import type { serverDatabase } from './thread-database.ts'
import { ThreadStoreError } from './thread-store-error.ts'

export type StagedDatabase = NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>

type View = ReturnType<typeof stagedHistory>

type Cell = NonNullable<AppendInput['cell']>

type Commit = Extract<AppendResult, { _tag: 'Committed' }>

export const stagingLimit = 256

const createBatch = (view: View, isolated: boolean) => ({
  isolated,
  cursor: view.cursor(),
  snapshot: Option.none<CellValues>(),
  conditionalFrom: Option.none<number>(),
  events: new Array<ThreadEvent>(),
  data: new Array<ThreadEventData>(),
  recorded: new Array<number>(),
  cells: new Array<NonNullable<StagedWrite['cells']>[number]>(),
  outputs: new Array<NonNullable<StagedWrite['outputs']>[number]>(),
  done: Deferred.makeUnsafe<void, ThreadStoreError>() satisfies Confirmation,
})

type Batch = ReturnType<typeof createBatch> & { ifActive?: RunId }

const timestamps = (times: ReadonlyArray<number>) => {
  const first = times[0]

  return first !== undefined && times.every((time) => time === first) ? first : times
}

export const rejectedAppend = (cause: unknown) =>
  new ThreadStoreError({ operation: 'append', cause })

export const makeStagedBatches = (
  database: StagedDatabase,
  threadId: ThreadId,
  view: View,
  scope: Scope.Scope,
  clock: Clock.Clock,
  observe: (event: ThreadEvent) => void,
) => {
  let queued: Batch | undefined
  let flight: Batch | undefined
  let failure: ThreadStoreError | undefined
  let isolated = false
  let writingValues = 0

  const discardQueued = (error: ThreadStoreError) => {
    const waiting = queued

    queued = undefined

    if (waiting) {
      view.discarded.discard(waiting.events)

      Deferred.doneUnsafe(waiting.done, Effect.fail(error))
    }
  }

  const fail = (batch: Batch, cause: unknown) => {
    const error = rejectedAppend(cause)

    writingValues = 0

    flight = undefined

    view.discarded.discard(batch.events)

    if (batch.isolated) {
      view.retract(batch.events, batch.cursor.after)
    } else {
      failure = error

      discardQueued(error)
    }

    Deferred.doneUnsafe(batch.done, Effect.fail(error))
  }

  const reconcile = (batch: Batch, staged: NonNullable<Commit['staged']>) => {
    if (staged.after !== batch.cursor.after) {
      for (const [index, event] of batch.events.entries()) {
        batch.events[index] = { ...event, sequence: staged.after + index + 1 }
      }
    }

    let corrected = false

    for (const { index, cell } of staged.changes) {
      const event = Arr.getUnsafe(batch.events, index)

      if (cell._tag === 'Started') {
        batch.snapshot = Option.some(cell.snapshot)

        view.setSnapshot(cell.snapshot)
      } else if (event._tag === 'CellEnded' && event.status !== cell.event.status) {
        batch.events[index] = {
          ...cell.event,
          sequence: event.sequence,
          recordedAt: event.recordedAt,
        }

        corrected = true
      }
    }

    return corrected
  }

  const confirm = (batch: Batch, { receipts, staged }: Commit) => {
    if (!staged) {
      throw lostWorkerError()
    }

    batch.events.length = receipts.length

    const corrected = reconcile(batch, staged)

    if (staged.emptyValues) {
      view.setSnapshot([])
    }

    for (const { cell } of batch.cells) {
      if (cell._tag === 'Commit' && cell.writes.length) {
        writingValues--

        view.setSnapshot(undefined)
      }
    }

    if (batch.ifActive !== undefined) {
      view.append(batch.events)
    } else if (Option.isSome(batch.conditionalFrom) && !staged.moved) {
      view.append(batch.events.slice(batch.conditionalFrom.value))
    }

    view.confirm(batch.events, receipts, staged.moved || corrected)

    batch.events.forEach(observe)

    flight = undefined

    Deferred.doneUnsafe(batch.done, Effect.void)
  }

  const drain = Effect.gen(function* () {
    while (queued && !flight) {
      const batch = queued

      flight = batch

      queued = undefined

      const { cursor, data, cells, recorded, outputs, conditionalFrom } = batch

      const commit = database.writer.commit({
        threadId,
        events: data,
        ...(batch.ifActive !== undefined && { ifActive: batch.ifActive }),
        staged: {
          ...cursor,
          recorded: timestamps(recorded),
          ...(cells.length && { cells }),
          ...(outputs.length && { outputs }),
          ...(Option.isSome(conditionalFrom) && { conditionalFrom: conditionalFrom.value }),
          ...(view.snapshot() === undefined && { checkValues: true }),
        },
      })

      const work =
        (yield* Effect.tracer) === Tracer.nativeTracer
          ? commit
          : commit.pipe(
              Effect.withSpan(
                historyWriteSpan,
                { attributes: { threadId, eventCount: data.length } },
                { captureStackTrace: false },
              ),
            )

      yield* work.pipe(
        Effect.map((result) => confirm(batch, result)),
        Effect.catchCause((cause) => Effect.sync(() => fail(batch, Cause.squash(cause)))),
      )
    }
  })

  const send = (eager: boolean) =>
    Effect.forkIn(drain, scope, { uninterruptible: true, startImmediately: eager })

  const flushForLaunch = Effect.suspend(() => {
    if (!queued) {
      return Effect.void
    }

    return flight ? Effect.yieldNow : Effect.asVoid(send(true))
  })

  const settle = Effect.suspend(() => {
    if (failure) {
      return Effect.fail(failure)
    }

    const target = queued ?? flight

    if (!target) {
      return Effect.succeed(view.moved())
    }

    const done = Deferred.await(target.done)

    return Effect.map(target.isolated ? Effect.ignore(done) : done, view.moved)
  })

  const predict = (
    batch: Batch,
    events: ReadonlyArray<ThreadEventData>,
    index: number,
    cell?: Cell,
  ) => {
    const recordedAt = clock.currentTimeMillisUnsafe()

    return events.map((event, offset): ThreadEvent => {
      const sequence = batch.cursor.after + index + offset + 1

      const data =
        cell?._tag === 'Commit' && event._tag === 'CellEnded' && event.status === 'Completed'
          ? view.completion({ ...event, status: 'Completed' }, cell.stop)
          : event

      batch.recorded.push(recordedAt)

      batch.data.push(event)

      const staged = { ...data, recordedAt, sequence }

      batch.events.push(staged)

      return staged
    })
  }

  const add = (events: ReadonlyArray<ThreadEventData>, output?: RetainedOutput, cell?: Cell) => {
    const batch: Batch = queued ?? createBatch(view, isolated)
    const index = batch.events.length
    const predicted = predict(batch, events, index, cell)

    if (output) {
      batch.outputs.push({ index: index + events.length - 1, output })
    }

    if (cell) {
      batch.cells.push({ index, cell })

      if (cell._tag === 'Commit' && cell.writes.length) {
        writingValues++
      }
    }

    queued = batch

    return { predicted, index, batch }
  }

  const stage = Effect.fnUntraced(function* (
    events: ReadonlyArray<ThreadEventData>,
    output?: RetainedOutput,
    cell?: Cell,
  ) {
    if (failure) {
      return yield* failure
    }

    const eager = events[0]?._tag === 'InputAccepted'
    const schedule = !flight && (!queued || eager)
    const result = add(events, output, cell)

    view.append(result.predicted)

    if (schedule) {
      yield* send(eager)
    }

    if (events.length > stagingLimit) {
      yield* Deferred.await(result.batch.done)
    }

    return result
  })

  const commitIfActive = Effect.fnUntraced(function* (
    events: ReadonlyArray<ThreadEventData>,
    output: RetainedOutput | undefined,
    runId: RunId,
  ) {
    yield* settle

    const { batch } = add(events, output)

    batch.ifActive = runId

    yield* drain

    yield* Deferred.await(batch.done)

    return batch.events
  })

  const commitConditionally = Effect.fnUntraced(function* (events: ReadonlyArray<ThreadEventData>) {
    const { batch, index } = add(events)

    batch.conditionalFrom = Option.some(index)

    yield* drain

    yield* Deferred.await(batch.done)

    return batch.events.length > index
  })

  const isolate = <A>(work: Effect.Effect<A, ThreadStoreError>) =>
    Effect.suspend(() => {
      isolated = true

      return work
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          isolated = false
        }),
      ),
    )

  return {
    stage,
    settle,
    isolate,
    flushForLaunch,
    commitConditionally,
    commitIfActive,
    failure: () => failure,
    clearFailure: () => {
      failure = undefined
    },
    size: () => (flight?.events.length ?? 0) + (queued?.events.length ?? 0),
    busy: () => flight !== undefined || !!queued?.cells.length,
    writesValues: () => writingValues > 0,
  }
}
