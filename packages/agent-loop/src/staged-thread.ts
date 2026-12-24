import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Option, Semaphore } from 'effect'
import type { Scope, Clock } from 'effect'

import type { CellCompletion } from './cell-commit.ts'
import type { CellWrites } from './cell-values.ts'
import { lostWorkerError } from './database-protocol.ts'
import type { AppendInput } from './database-protocol.ts'
import type { RetainedOutput } from './retained-output.ts'
import { makeStagedBatches, rejectedAppend, stagingLimit } from './staged-batches.ts'
import type { StagedDatabase } from './staged-batches.ts'
import { confirmed, orderCommands } from './staged-commands.ts'
import type { Confirmation, Direct } from './staged-commands.ts'
import { stagedHistory } from './staged-history.ts'
import type { ThreadStoreError } from './thread-store-error.ts'
import type { ThreadStore } from './thread-store.ts'

type Start = Extract<ThreadEventData, { _tag: 'CellStarted' }>

type Call = Extract<ThreadEventData, { _tag: 'ToolCallStarted' }>

type Append = Direct<ReadonlyArray<ThreadEvent>>

const discardedStart = () => rejectedAppend('Discarded start.')

export const makeStagedThread = (
  database: StagedDatabase,
  threadId: ThreadId,
  scope: Scope.Scope,
  clock: Clock.Clock,
  observe: (event: ThreadEvent) => void,
) => {
  const token = Symbol()
  const view = stagedHistory(threadId, database.history)
  const gate = Semaphore.makeUnsafe(1)
  const batches = makeStagedBatches(database, threadId, view, scope, clock, observe)
  const { settle, failure } = batches
  let closed = false

  const release = () => {
    view.publish(clock.currentTimeMillisUnsafe())

    view.reset()
  }

  const readForRun = (inputId?: InputId, refresh?: 'Revalidate') =>
    gate.withPermit(
      Effect.gen(function* () {
        const failed = failure()

        if (failed) {
          return yield* failed
        }

        if (refresh || view.needsRead(inputId)) {
          yield* settle

          view.publish(clock.currentTimeMillisUnsafe())

          yield* view.load(inputId)
        }

        return view.read()
      }),
    )

  const reserve = Effect.fnUntraced(function* (events: ReadonlyArray<ThreadEventData>) {
    const failed = failure()

    if (failed) {
      return yield* failed
    }

    if (closed) {
      return yield* rejectedAppend('Thread ownership ended.')
    }

    if (!view.loaded()) {
      yield* view.load()
    }

    if (view.discarded.invalid(events)) {
      return yield* discardedStart()
    }

    if (batches.size() + events.length > stagingLimit) {
      yield* settle
    }
  })

  const enqueue = (
    events: ReadonlyArray<ThreadEventData>,
    output?: RetainedOutput,
    cell?: AppendInput['cell'],
  ) => Effect.andThen(reserve(events), batches.stage(events, output, cell))

  type Staged = Effect.Success<ReturnType<typeof enqueue>>

  const awaited = ({ batch, index, predicted }: Staged) =>
    Effect.map(Deferred.await(batch.done), () =>
      batch.events.slice(index, index + predicted.length),
    )

  const inOrder = orderCommands(
    token,
    gate,
    settle,
    () => closed || failure() !== undefined,
    batches.isolate,
  )

  const ordered = <A>(
    events: ReadonlyArray<ThreadEventData>,
    work: Effect.Effect<A, ThreadStoreError>,
    direct: Direct<A>,
    durable: boolean,
  ) => {
    const own = Effect.suspend(() => {
      if (!closed) {
        return work
      }

      return view.discarded.invalid(events) ? Effect.fail(discardedStart()) : direct()
    })

    return Effect.uninterruptible(inOrder(own, durable ? direct : undefined))
  }

  const observed =
    <A>(direct: Direct<A>, events: (saved: A) => ReadonlyArray<ThreadEvent>): Direct<A> =>
    () =>
      Effect.tap(direct(), (saved) => Effect.sync(() => events(saved).forEach(observe)))

  const writeInTransaction = (events: ReadonlyArray<ThreadEventData>, direct: Append) =>
    Effect.gen(function* () {
      if (failure() || batches.size() !== 0 || closed) {
        return yield* rejectedAppend('Settle staged writes before entering a writer transaction.')
      }

      if (view.discarded.invalid(events)) {
        return yield* discardedStart()
      }

      const saved = yield* direct()

      yield* database.writer.sql.afterCommit(
        Effect.sync(() => {
          view.confirm([], [], true)

          saved.forEach(observe)
        }),
      )

      return saved
    }).pipe(
      gate.withPermitsIfAvailable(1),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(rejectedAppend('Thread has pending writes.')),
          onSome: Effect.succeed,
        }),
      ),
    )

  const write = (
    events: ReadonlyArray<ThreadEventData>,
    output: RetainedOutput | undefined,
    direct: Append,
    durable: boolean,
    ifActive?: RunId,
  ) => {
    const staged = ordered(
      events,
      Effect.gen(function* () {
        if (!events.length) {
          if (durable || failure()) {
            yield* settle
          }

          return []
        }

        if (ifActive !== undefined) {
          yield* reserve(events)

          return yield* batches.commitIfActive(events, output, ifActive)
        }

        const staged = yield* enqueue(events, output)

        return durable || events.length > stagingLimit ? yield* awaited(staged) : staged.predicted
      }),
      observed(direct, (saved) => saved),
      durable,
    )

    return ifActive === undefined
      ? staged
      : Effect.flatMap(
          Effect.serviceOption(database.writer.sql.transactionService),
          (transaction) =>
            Option.isSome(transaction) ? writeInTransaction(events, direct) : staged,
        )
  }

  const call = (event: Call, direct: Append) =>
    ordered<Confirmation>(
      [event],
      Effect.map(enqueue([event]), ({ batch }) => batch.done),
      () => Effect.as(observed(direct, (saved) => saved)(), confirmed),
      false,
    )

  const start = (
    event: Start,
    direct: Direct<Effect.Success<ReturnType<ThreadStore['Service']['startCell']>>>,
    durable: boolean,
  ) =>
    ordered(
      [event],
      Effect.gen(function* () {
        if (batches.writesValues()) {
          yield* settle
        }

        const resident = durable ? undefined : view.snapshot()

        const staged = yield* enqueue(
          [event],
          undefined,
          resident ? undefined : { _tag: 'Snapshot' },
        )

        const events = resident ? staged.predicted : yield* awaited(staged)
        const saved = events[0]
        const snapshot = resident ?? Option.getOrUndefined(staged.batch.snapshot)

        if (saved?._tag !== 'CellStarted' || !snapshot) {
          return yield* rejectedAppend(lostWorkerError())
        }

        return { event: saved, snapshot }
      }),
      observed(direct, (saved) => [saved.event]),
      durable,
    )

  const complete = (
    event: CellCompletion,
    writes: CellWrites,
    stop: SharedArrayBuffer,
    direct: Direct<Effect.Success<ReturnType<ThreadStore['Service']['commitCell']>>>,
    durable: boolean,
  ) => {
    const awaits = durable || writes.length > 0

    return ordered(
      [event],
      Effect.gen(function* () {
        const staged = yield* enqueue([event], undefined, {
          _tag: 'Commit',
          writes,
          stop: awaits ? stop : stop.slice(0),
        })

        const events = awaits ? yield* awaited(staged) : staged.predicted
        const saved = events[0]

        return saved?._tag === 'CellEnded' ? saved : yield* rejectedAppend(lostWorkerError())
      }),
      observed(direct, (saved) => [saved]),
      durable,
    )
  }

  const finish = (events: ReadonlyArray<ThreadEventData>) =>
    gate
      .withPermit(
        Effect.gen(function* () {
          yield* reserve(events)

          if (batches.busy()) {
            yield* settle
          }

          const failed = failure()

          if (failed) {
            return yield* failed
          }

          return view.moved() || !events.length ? false : yield* batches.commitConditionally(events)
        }),
      )
      .pipe(Effect.uninterruptible)

  const recover = (stop: Effect.Effect<void>) =>
    Effect.suspend(() =>
      failure()
        ? gate.withPermit(
            Effect.gen(function* () {
              yield* stop

              if (failure()) {
                release()

                batches.clearFailure()
              }
            }),
          )
        : stop,
    )

  const close = gate.withPermit(
    Effect.gen(function* () {
      closed = true

      yield* Effect.ignore(settle)

      release()
    }),
  )

  return {
    token,
    write,
    call,
    start,
    complete,
    flushForLaunch: batches.flushForLaunch,
    settle,
    finish,
    recover,
    close,
    readForRun,
  }
}
