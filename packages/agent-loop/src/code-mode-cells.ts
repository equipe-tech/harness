import { CellId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import type { CellDelivery, CellWorkerShutdown } from '@harness/contracts/thread-event'
import { Context, Deferred, Effect, Layer, Option, Result } from 'effect'

import { AttachmentStore } from './attachment-store.ts'
import { playCell } from './cell-playback.ts'
import type { CellStart } from './cell-playback.ts'
import type { CellTool, WorkerMessage } from './cell-protocol.ts'
import { checkpointReads } from './cell-recovery.ts'
import { CellStream, compileCellRuntime } from './cell-runtime.ts'
import type { CellValues } from './cell-values.ts'
import { ThreadStore } from './thread-store.ts'
import type { ThreadStoreError } from './thread-store.ts'
import { ToolFailure } from './tool-registry.ts'

export type CellOwner = { readonly threadId: ThreadId; readonly runId: RunId }

type Closure = 'Cancelled' | 'RunEnded' | 'Terminated' | 'Interrupted'

type Terminal =
  | {
      readonly _tag: 'Completed'
      readonly value?: string
      readonly truncated?: true
      readonly checkpoint?: string
    }
  | {
      readonly _tag: 'Failed'
      readonly message: string
      readonly line?: number
      readonly truncated?: true
    }
  | { readonly _tag: 'Interrupted'; readonly reason: Closure | 'TimedOut' }

type CellState = { readonly _tag: 'Running' } | Terminal

export type Playback =
  | Exclude<Terminal, { _tag: 'Completed' }>
  | Extract<WorkerMessage, { _tag: 'Done' }>

export type Cell = CellOwner & {
  readonly replayOf?: CellId
  readonly id: CellId
  readonly output: CellStream
  readonly stop: Deferred.Deferred<Closure>
  readonly done: Deferred.Deferred<void, ToolFailure>
  readonly calls: Set<Deferred.Deferred<void>>
  observing: boolean
  state: CellState
  workerShutdown?: CellWorkerShutdown
}

export type CellObservation = {
  readonly replayOf?: CellId
  readonly cellId: CellId
  readonly state: Terminal | { readonly _tag: 'Yielded' }
  readonly output: string
  readonly imageNotices?: string
  readonly images?: ReadonlyArray<InputAttachment>
  readonly truncated?: true
}

type ObservationOptions = {
  readonly yieldTimeMs: number
  readonly yieldRequested: Effect.Effect<void>
  readonly terminate?: boolean
}

const interrupted = (reason: Closure | 'TimedOut') => ({ _tag: 'Interrupted', reason }) as const

const sameOwner = (cell: CellOwner, owner: CellOwner) =>
  cell.threadId === owner.threadId && cell.runId === owner.runId

const observedState = (cell: Cell, options: ObservationOptions): CellObservation['state'] =>
  cell.state._tag === 'Running' || (!options.terminate && cell.output.hasCheckpoint)
    ? { _tag: 'Yielded' }
    : cell.state

const journalFailure = () => new ToolFailure({ message: 'Could not record the JavaScript cell.' })

const printedOutput = (printed: ReturnType<CellStream['drain']>) => ({
  output: printed?.text ?? '',
  ...(printed?.truncated && { truncated: printed.truncated }),
})

const collectOutput = Effect.fnUntraced(function* (
  output: CellStream,
  status: CellDelivery['status'],
  store: AttachmentStore['Service'] | undefined,
) {
  const selected = output.drainImages(status)
  const printed = output.drain(status)

  output.endObservation()

  const images: Array<InputAttachment> = []
  const omitted: Array<string> = []

  for (const image of selected) {
    const saved = store && (yield* Effect.result(store.saveCellImage(image)))

    if (saved && Result.isSuccess(saved)) {
      images.push(saved.success)
    } else {
      omitted.push(`[Image not sent: ${image.name} (could not save image).]`)
    }
  }

  return {
    ...printedOutput(printed),
    ...(omitted.length > 0 && { imageNotices: omitted.join('\n') }),
    ...(images.length > 0 && { images }),
  }
})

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

  const completed = {
    ...event,
    status: 'Completed',
    ...(output.checkpoint && { checkpoint: output.checkpoint }),
  } as const

  const saved = yield* store.commitCell(cell.threadId, completed, writes ?? [], stopped)

  if (saved.status === 'Failed') {
    return { _tag: 'Failed', message: 'Concurrent writes exceeded the thread storage limit.' }
  }

  if (saved.status !== 'Completed') {
    return interrupted(stopped() ? yield* Deferred.await(cell.stop) : 'Interrupted')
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

type Runtime = Effect.Success<typeof compileCellRuntime>

let compiledRuntimePromise: Promise<Runtime> | null = null

const sharedCellRuntime: Effect.Effect<Runtime, ToolFailure> = Effect.suspend(() => {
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
    readonly start: (input: CellStart) => Effect.Effect<CellId, ToolFailure>
    readonly checkpoint: (
      owner: CellOwner,
      cellId: CellId,
      tools: ReadonlyArray<CellTool>,
    ) => Effect.Effect<ReturnType<typeof checkpointReads>, ToolFailure>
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
      const attachments = Option.getOrUndefined(yield* Effect.serviceOption(AttachmentStore))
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

      const drive = (cell: Cell, input: CellStart, snapshot: CellValues) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const execute = runtime.pipe(
              Effect.flatMap((compiled) => playCell(cell, input, snapshot, compiled, workers)),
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

      const start = (input: CellStart) =>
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

            const replay = 'replay' in input ? { replayOf: input.replay.cellId } : {}

            const cell: Cell = {
              ...replay,
              id,
              threadId,
              runId,
              state: { _tag: 'Running' },
              output: new CellStream(),
              stop: Deferred.makeUnsafe(),
              done: Deferred.makeUnsafe(),
              calls: new Set(),
              observing: false,
            }

            cells.set(id, cell)

            threads.set(threadId, cells)

            const event = { _tag: 'CellStarted', runId, cellId: id, toolCallId, ...replay } as const

            const started: Effect.Effect<{ snapshot: CellValues }, ThreadStoreError> =
              'replay' in input || input.durable
                ? store.append(threadId, event).pipe(Effect.as({ snapshot: [] }))
                : store.startCell(threadId, event)

            const { snapshot } = yield* started.pipe(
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
              yield* Effect.raceAllFirst([
                finished,
                cell.output.awaitYield(),
                options.yieldRequested,
              ]).pipe(Effect.timeoutOption(options.yieldTimeMs))
            }

            const state = observedState(cell, options)

            const delivery = state._tag === 'Yielded' ? 'Yielded' : 'Collected'

            if (delivery === 'Collected') {
              remove(cell)
            }

            return {
              cellId,
              state,
              ...(cell.replayOf && { replayOf: cell.replayOf }),
              ...(yield* collectOutput(cell.output, delivery, attachments)),
            }
          }).pipe(
            Effect.tapError(() => Effect.sync(() => remove(cell))),
            Effect.ensuring(
              Effect.sync(() => {
                cell.output.endObservation()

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
        checkpoint: ({ threadId, runId }, cellId, tools) =>
          store.read(threadId).pipe(
            Effect.map((history) => checkpointReads(history, runId, cellId, tools)),
            Effect.mapError(
              () =>
                new ToolFailure({
                  message: 'Could not read the checkpoint journal. No live tools ran.',
                }),
            ),
          ),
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
