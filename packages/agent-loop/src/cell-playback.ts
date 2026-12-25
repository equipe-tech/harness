import type { CellId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Deferred, Effect, Equal, FiberSet } from 'effect'

import { cellTransportLimit } from './cell-protocol.ts'
import type { CellTool, WorkerMessage } from './cell-protocol.ts'
import { durableRead } from './cell-recovery.ts'
import type { ReadReplay } from './cell-recovery.ts'
import { compileCellRuntime, openCellWorker } from './cell-runtime.ts'
import type { CellValues } from './cell-values.ts'
import type { Cell, CellOwner, Playback } from './code-mode-cells.ts'
import { KeepCellObserved } from './nested-waits.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import { ToolFailure } from './tool-registry.ts'

type Call = Extract<WorkerMessage, { _tag: 'Call' }>

type WorkerPort = Effect.Success<ReturnType<typeof openCellWorker>>

export type CellStart = CellOwner & {
  readonly toolCallId: ToolCallId
  readonly source: string
  readonly tools: ReadonlyArray<CellTool>
} & (
    | { readonly invoke: InvokeCellTool; readonly durable?: true }
    | { readonly replay: ReadReplay; readonly checkpoint?: string }
  )

export type InvokeCellTool = (
  cellId: CellId,
  call: Call,
  project: ToolOutcomeProjection,
) => Effect.Effect<ToolOutcome, ToolFailure>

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

const cellCalls = (cell: Cell, input: CellStart, worker: WorkerPort, calls: FiberSet.FiberSet) => {
  let consumed = 0
  let remaining = cellJournalLimit

  const reserveBytes = (size: number) => {
    if (size > remaining) {
      return false
    }

    remaining -= size

    return true
  }

  const reserve = (value: unknown) => reserveBytes(jsonBytes(value))

  const reserveCall = (message: Call) => reserveBytes(message.size ?? jsonBytes(message.arguments))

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

  const call = Effect.fnUntraced(function* (message: Call) {
    const sendResult = (result: ReturnType<typeof nestedResult>) =>
      worker.send({ _tag: 'Result', id: message.id, result })

    if ('replay' in input) {
      const read = input.replay.reads[consumed]

      if (
        !read ||
        read.name !== message.name ||
        (read.line !== undefined && read.line !== message.line) ||
        !Equal.equals(read.args, message.arguments)
      ) {
        return yield* new ToolFailure({ message: 'Read does not match the next receipt.' })
      }

      consumed++

      return yield* sendResult(nestedResult(read.outcome))
    }

    if (input.durable && !durableRead(message.name)) {
      return yield* new ToolFailure({
        message: 'Only recorded read tools are available in durable cells.',
      })
    }

    if (!reserveCall(message)) {
      return yield* sendResult(
        nestedFailure('Nested tool call not run: arguments exceed the cell journal budget.'),
      )
    }

    yield* FiberSet.run(
      calls,
      input.invoke(cell.id, message, project).pipe(
        Effect.provideService(KeepCellObserved, cell.waits.keepObserved),
        Effect.catchTag('ToolFailure', ({ message }) =>
          Effect.succeed({ _tag: 'Failed', message } as const),
        ),
        Effect.map(nestedResult),
        Effect.flatMap(sendResult),
      ),
    )
  })

  const complete = (message: Extract<WorkerMessage, { _tag: 'Done' }>): Playback => {
    if (message.checkpoint && (!('invoke' in input) || !input.durable || message.writes)) {
      return { _tag: 'Failed', message: 'Unexpected cell checkpoint.' }
    }

    if ('replay' in input && (message.writes || consumed !== input.replay.reads.length)) {
      return { _tag: 'Failed', message: 'Expected all recorded reads and no writes.' }
    }

    return message
  }

  return { call, complete }
}

const cellMode = (input: CellStart, snapshot: CellValues, runtime: string) => {
  if ('invoke' in input) {
    return input.durable ? { durability: { runtime } } : { snapshot }
  }

  const resume = input.checkpoint
    ? { digest: input.checkpoint, reads: input.replay.reads.length }
    : undefined

  return { historical: true as const, ...(resume && { durability: { runtime, resume } }) }
}

const dispatch = Effect.fnUntraced(function* (
  cell: Cell,
  input: CellStart,
  worker: WorkerPort,
  calls: FiberSet.FiberSet,
): Effect.fn.Return<Playback, ToolFailure> {
  const { call, complete } = cellCalls(cell, input, worker, calls)

  while (true) {
    const message = yield* worker.receive

    if (Deferred.isDoneUnsafe(cell.stop)) {
      return { _tag: 'Interrupted', reason: yield* Deferred.await(cell.stop) }
    }

    switch (message._tag) {
      case 'Call':
        yield* call(message)

        break
      case 'Done':
        return complete(message)
      case 'Error':
        return { ...message, _tag: 'Failed' }
    }
  }
})

export const playCell = (
  cell: Cell,
  input: CellStart,
  snapshot: CellValues,
  workers: Map<ThreadId, number>,
): Effect.Effect<Playback, ToolFailure> =>
  Effect.scoped(
    Effect.gen(function* () {
      const stopped = Deferred.await(cell.stop)

      const open = Effect.gen(function* () {
        const { wasm, fingerprint } = yield* compileCellRuntime
        const { source, tools } = input
        const mode = cellMode(input, snapshot, fingerprint)

        return yield* openCellWorker(
          { wasm, source, tools, ...mode },
          workers,
          cell.threadId,
          cell.output,
          (outcome) => {
            cell.workerShutdown = outcome
          },
        )
      })

      const worker = yield* Effect.raceFirst(stopped, open)

      if (typeof worker === 'string') {
        return { _tag: 'Interrupted', reason: worker }
      }

      const calls = yield* FiberSet.make()

      const result = yield* Effect.raceFirst(stopped, dispatch(cell, input, worker, calls))

      if (typeof result !== 'string' && !Deferred.isDoneUnsafe(cell.stop)) {
        if (result._tag === 'Done') {
          worker.accept(result)
        }

        return result
      }

      const reason = yield* stopped

      if (reason === 'Cancelled') {
        yield* FiberSet.awaitEmpty(calls)
      }

      return { _tag: 'Interrupted', reason }
    }),
  )
