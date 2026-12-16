import { CellId } from '@harness/contracts/ids'
import type { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { CellWorkerShutdown } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Context, Deferred, Effect, Layer, Result, Scope } from 'effect'

import { CellOutput } from './cell-output.ts'
import { cellTransportLimit } from './cell-protocol.ts'
import type { CellTool, WorkerMessage } from './cell-protocol.ts'
import { compileCellRuntime, openCellWorker } from './cell-runtime.ts'
import type { CellValues } from './cell-values.ts'
import { ThreadStore } from './thread-store.ts'
import type { ThreadStoreError } from './thread-store.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import { ToolFailure } from './tool-registry.ts'

export type CellOwner = { readonly threadId: ThreadId; readonly runId: RunId }

type Call = Extract<WorkerMessage, { _tag: 'Call' }>

type Start = CellOwner & {
  readonly toolCallId: ToolCallId
  readonly source: string
  readonly tools: ReadonlyArray<CellTool>
  readonly invoke: (
    cellId: CellId,
    call: Call,
    project: ToolOutcomeProjection,
  ) => Effect.Effect<ToolOutcome, ToolFailure>
}

type Closure = 'Cancelled' | 'RunEnded' | 'Terminated' | 'Interrupted'

type Terminal =
  | { readonly _tag: 'Completed'; readonly value?: string; readonly truncated?: true }
  | {
      readonly _tag: 'Failed'
      readonly message: string
      readonly line?: number
      readonly truncated?: true
    }
  | { readonly _tag: 'Interrupted'; readonly reason: Closure | 'TimedOut' }

type CellState = { readonly _tag: 'Running' } | { readonly _tag: 'Yielded' } | Terminal

type Playback = Exclude<Terminal, { _tag: 'Completed' }> | Extract<WorkerMessage, { _tag: 'Done' }>

type Cell = CellOwner & {
  readonly id: CellId
  readonly output: CellOutput
  readonly stop: Deferred.Deferred<Closure>
  readonly done: Deferred.Deferred<void, ToolFailure>
  readonly calls: Set<Deferred.Deferred<void>>
  observing: boolean
  state: CellState
  workerShutdown?: CellWorkerShutdown
}

export type CellObservation = {
  readonly cellId: CellId
  readonly state: Exclude<CellState, { _tag: 'Running' }>
  readonly output: string
  readonly truncated?: true
}

type ObservationOptions = {
  readonly yieldTimeMs: number
  readonly yieldRequested: Effect.Effect<void>
  readonly terminate?: boolean
}

const interrupted = (reason: Closure | 'TimedOut') => ({ _tag: 'Interrupted', reason }) as const

const cellJournalLimit = 8 * 1024 * 1024
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const nestedFailure = (message: string) => ({ _tag: 'Failure', message }) as const

const oversizedResult =
  'The nested tool result exceeded the cell transport limit. Its actions may have run.'

const nestedResult = (outcome: ToolOutcome) => {
  switch (outcome._tag) {
    case 'Completed':
      return jsonBytes(outcome.content) <= cellTransportLimit
        ? ({ _tag: 'Success', value: outcome.content } as const)
        : nestedFailure(oversizedResult)
    case 'Failed':
      return nestedFailure(
        jsonBytes(outcome.message) <= cellTransportLimit ? outcome.message : oversizedResult,
      )
    default:
      return nestedFailure('The nested tool call was interrupted.')
  }
}

const sameOwner = (cell: CellOwner, owner: CellOwner) =>
  cell.threadId === owner.threadId && cell.runId === owner.runId

const journalFailure = () => new ToolFailure({ message: 'Could not record the JavaScript cell.' })

const playCell = (
  cell: Cell,
  { source, tools, invoke }: Start,
  snapshot: CellValues,
  wasm: WebAssembly.Module,
  workers: Map<ThreadId, Set<Worker>>,
): Effect.Effect<Playback, ToolFailure> =>
  Effect.scopedWith((scope) =>
    Effect.gen(function* () {
      const worker = yield* Scope.provide(scope)(
        openCellWorker({ wasm, source, tools, snapshot }, workers, cell.threadId, (outcome) => {
          cell.workerShutdown = outcome
        }),
      )

      let remaining = cellJournalLimit

      const reserve = (value: unknown) => {
        const size = jsonBytes(value)

        if (size > remaining) {
          return false
        }

        remaining -= size

        return true
      }

      const project: ToolOutcomeProjection = (outcome) =>
        Effect.sync(() =>
          reserve(outcome)
            ? outcome
            : {
                _tag: 'Failed',
                message:
                  'The nested tool result exceeded the cell journal budget. Its actions may have run.',
              },
        )

      while (true) {
        const message = yield* worker.receive

        switch (message._tag) {
          case 'Call': {
            const sendResult = (result: ReturnType<typeof nestedResult>) =>
              worker.send({ _tag: 'Result', id: message.id, result })

            if (!reserve(message.arguments)) {
              yield* sendResult(
                nestedFailure(
                  'Nested tool call not run: arguments exceed the cell journal budget.',
                ),
              )

              break
            }

            const settled = Deferred.makeUnsafe<void>()

            cell.calls.add(settled)

            yield* Effect.forkIn(
              invoke(cell.id, message, project).pipe(
                Effect.catchTag('ToolFailure', ({ message }) =>
                  Effect.succeed({ _tag: 'Failed', message } as const),
                ),
                Effect.map(nestedResult),
                Effect.flatMap(sendResult),
                Effect.ensuring(
                  Deferred.succeed(settled, undefined).pipe(
                    Effect.andThen(Effect.sync(() => cell.calls.delete(settled))),
                  ),
                ),
              ),
              scope,
              { startImmediately: true },
            )

            break
          }
          case 'Output':
            cell.output.append(message)

            break
          case 'Done':
            return message
          case 'Error':
            return { ...message, _tag: 'Failed' }
        }
      }
    }),
  )

const finishCell = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  cell: Cell,
  result: Playback,
): Effect.fn.Return<Terminal, ThreadStoreError> {
  const event = {
    _tag: 'CellEnded',
    runId: cell.runId,
    cellId: cell.id,
    ...(cell.workerShutdown && { workerShutdown: cell.workerShutdown }),
  } as const

  const stopped = () => Deferred.isDoneUnsafe(cell.stop)

  const state = stopped() ? interrupted(yield* Deferred.await(cell.stop)) : result

  if (state._tag !== 'Done') {
    yield* store.append(cell.threadId, { ...event, status: state._tag })

    return state
  }

  const { writes, ...output } = state
  const completed = { ...event, status: 'Completed' } as const

  if (writes) {
    const saved = yield* store.commitCell(cell.threadId, completed, writes, stopped)

    if (saved.status === 'Failed') {
      return { _tag: 'Failed', message: 'Concurrent writes exceeded the thread storage limit.' }
    }

    if (saved.status !== 'Completed') {
      return interrupted(stopped() ? yield* Deferred.await(cell.stop) : 'Interrupted')
    }
  } else {
    yield* store.append(cell.threadId, completed)
  }

  return { ...output, _tag: 'Completed' }
})

const settleCalls = (cell: Cell): Effect.Effect<void> =>
  Effect.suspend(() => {
    const pending = [...cell.calls]

    return pending.length === 0
      ? Effect.void
      : Effect.forEach(pending, Deferred.await, { discard: true }).pipe(
          Effect.andThen(settleCalls(cell)),
        )
  })

let compiledRuntimePromise: Promise<WebAssembly.Module> | null = null

const sharedCellRuntime: Effect.Effect<WebAssembly.Module, ToolFailure> = Effect.suspend(() => {
  const current =
    compiledRuntimePromise ??
    Effect.runPromise(compileCellRuntime).catch((error: unknown) => {
      compiledRuntimePromise = null

      throw error
    })

  compiledRuntimePromise = current

  return Effect.tryPromise({
    try: () => current,
    catch: () => new ToolFailure({ message: 'Could not initialize the JavaScript cell runtime.' }),
  })
})

export class CodeModeCells extends Context.Service<
  CodeModeCells,
  {
    readonly start: (input: Start) => Effect.Effect<CellId, ToolFailure>
    readonly observe: (
      owner: CellOwner,
      cellId: CellId,
      options: ObservationOptions,
    ) => Effect.Effect<CellObservation, ToolFailure>
    readonly hasRun: (owner: CellOwner) => Effect.Effect<boolean>
    readonly closeRun: (
      owner: CellOwner,
      reason: Exclude<Closure, 'Terminated'>,
    ) => Effect.Effect<void>
  }
>()('@harness/agent-loop/CodeModeCells') {
  static readonly layer = Layer.effect(
    CodeModeCells,
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const scope = yield* Effect.scope

      const runtime = sharedCellRuntime

      const threads = new Map<ThreadId, Map<CellId, Cell>>()
      const workers = new Map<ThreadId, Set<Worker>>()

      const remove = ({ threadId, id }: Cell) => {
        const cells = threads.get(threadId)

        cells?.delete(id)

        if (cells?.size === 0) {
          threads.delete(threadId)
        }
      }

      const drive = (cell: Cell, input: Start, snapshot: CellValues) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const execute = runtime.pipe(
              Effect.flatMap((wasm) => playCell(cell, input, snapshot, wasm, workers)),
              Effect.raceFirst(
                Deferred.await(cell.stop).pipe(
                  Effect.tap((reason) =>
                    reason === 'Cancelled' ? settleCalls(cell) : Effect.void,
                  ),
                  Effect.map(interrupted),
                ),
              ),
              Effect.timeoutOrElse({
                duration: '5 minutes',
                orElse: () => Effect.succeed(interrupted('TimedOut')),
              }),
              Effect.catchTag('ToolFailure', ({ message }) =>
                Effect.succeed({ _tag: 'Failed', message } as const),
              ),
            )

            const exit = yield* Effect.exit(restore(execute))
            const state = exit._tag === 'Success' ? exit.value : interrupted('Interrupted')

            const persisted = yield* Effect.result(finishCell(store, cell, state))

            if (Result.isFailure(persisted)) {
              yield* Deferred.fail(cell.done, journalFailure())
            } else {
              cell.state = persisted.success

              yield* Deferred.succeed(cell.done, undefined)
            }
          }),
        )

      const start = (input: Start) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const { threadId, runId, toolCallId } = input
            const cells = threads.get(threadId) ?? new Map<CellId, Cell>()

            if (cells.size >= 64) {
              return yield* new ToolFailure({
                message: 'Too many uncollected JavaScript cells in this thread.',
              })
            }

            const id = CellId.make(crypto.randomUUID())

            const cell: Cell = {
              id,
              threadId,
              runId,
              state: { _tag: 'Running' },
              output: new CellOutput(),
              stop: Deferred.makeUnsafe(),
              done: Deferred.makeUnsafe(),
              calls: new Set(),
              observing: false,
            }

            cells.set(id, cell)

            threads.set(threadId, cells)

            const { snapshot } = yield* store
              .startCell(threadId, { _tag: 'CellStarted', runId, cellId: id, toolCallId })
              .pipe(
                Effect.mapError(journalFailure),
                Effect.tapError((error) =>
                  Effect.gen(function* () {
                    remove(cell)

                    yield* Deferred.fail(cell.done, error)
                  }),
                ),
              )

            yield* Effect.forkIn(Effect.interruptible(drive(cell, input, snapshot)), scope, {
              startImmediately: true,
            })

            return id
          }),
        )

      const observe = (owner: CellOwner, cellId: CellId, options: ObservationOptions) =>
        Effect.gen(function* () {
          const cell = threads.get(owner.threadId)?.get(cellId)

          if (!cell || !sameOwner(cell, owner)) {
            return yield* new ToolFailure({
              message: `No result available for cell ${cellId} in this run.`,
            })
          }

          if (cell.observing) {
            return yield* new ToolFailure({
              message: `Cell ${cellId} already has an active observer.`,
            })
          }

          cell.observing = true

          return yield* Effect.gen(function* () {
            const finished = Deferred.await(cell.done)

            if (options.terminate) {
              yield* Deferred.succeed(cell.stop, 'Terminated')

              yield* finished
            } else {
              yield* finished.pipe(
                Effect.raceFirst(options.yieldRequested),
                Effect.timeoutOption(options.yieldTimeMs),
              )
            }

            if (cell.state._tag === 'Running') {
              cell.state = { _tag: 'Yielded' }
            }

            if (cell.state._tag !== 'Yielded') {
              remove(cell)
            }

            const printed = cell.output.drain()

            return {
              cellId,
              state: cell.state,
              output: printed?.text ?? '',
              ...(printed?.truncated && { truncated: printed.truncated }),
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                cell.observing = false
              }),
            ),
          )
        })

      const closeRun = (owner: CellOwner, reason: Exclude<Closure, 'Terminated'>) =>
        Effect.gen(function* () {
          const owned = Array.from(threads.get(owner.threadId)?.values() ?? []).filter((cell) =>
            sameOwner(cell, owner),
          )

          yield* Effect.forEach(owned, (cell) => Deferred.succeed(cell.stop, reason), {
            discard: true,
          })

          yield* Effect.forEach(owned, (cell) => Deferred.await(cell.done).pipe(Effect.ignore), {
            discard: true,
          })

          for (const cell of owned) {
            remove(cell)
          }
        })

      return CodeModeCells.of({
        start,
        observe,
        hasRun: (owner) =>
          Effect.sync(
            () =>
              threads
                .get(owner.threadId)
                ?.values()
                .some((cell) => sameOwner(cell, owner)) ?? false,
          ),
        closeRun,
      })
    }),
  )
}
