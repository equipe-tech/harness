import type { CellId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Deferred, Effect, Equal, Scope } from 'effect'

import { cellTransportLimit } from './cell-protocol.ts'
import type { CellTool, WorkerMessage } from './cell-protocol.ts'
import { durableRead } from './cell-recovery.ts'
import type { ReadReplay } from './cell-recovery.ts'
import { openCellWorker } from './cell-runtime.ts'
import type { compileCellRuntime } from './cell-runtime.ts'
import type { CellValues } from './cell-values.ts'
import type { Cell, CellOwner, Playback } from './code-mode-cells.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import { ToolFailure } from './tool-registry.ts'

type Call = Extract<WorkerMessage, { _tag: 'Call' }>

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

const playback = ({ reads }: ReadReplay) => {
  let consumed = 0

  const next = (message: Call) => {
    const read = reads[consumed]

    if (
      !read ||
      read.name !== message.name ||
      (read.line !== undefined && read.line !== message.line) ||
      !Equal.equals(read.args, message.arguments)
    ) {
      return undefined
    }

    consumed++

    return nestedResult(read.outcome)
  }

  return {
    next,
    complete: (message: Extract<WorkerMessage, { _tag: 'Done' }>) =>
      !message.writes && consumed === reads.length,
  }
}

const cellCalls = (cell: Cell, input: CellStart, scope: Scope.Scope) => {
  const replay = 'replay' in input ? playback(input.replay) : undefined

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

  const call = Effect.fnUntraced(function* (
    message: Call,
    sendResult: (result: ReturnType<typeof nestedResult>) => Effect.Effect<void>,
  ) {
    if (!('invoke' in input)) {
      const result = replay?.next(message)

      if (!result) {
        return yield* new ToolFailure({ message: 'Read does not match the next receipt.' })
      }

      yield* sendResult(result)

      return
    }

    if (input.durable && !durableRead(message.name)) {
      return yield* new ToolFailure({
        message: 'Only recorded read tools are available in durable cells.',
      })
    }

    if (!reserve(message.arguments)) {
      yield* sendResult(
        nestedFailure('Nested tool call not run: arguments exceed the cell journal budget.'),
      )

      return
    }

    const settled = Deferred.makeUnsafe<void>()

    cell.calls.add(settled)

    yield* Effect.forkIn(
      input.invoke(cell.id, message, project).pipe(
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
  })

  return { call, replay }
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

const allowCheckpoint = (input: CellStart) => 'invoke' in input && input.durable

export const playCell = (
  cell: Cell,
  input: CellStart,
  snapshot: CellValues,
  { wasm, fingerprint }: Effect.Success<typeof compileCellRuntime>,
  workers: Map<ThreadId, Set<Worker>>,
): Effect.Effect<Playback, ToolFailure> =>
  Effect.scopedWith((scope) =>
    Effect.gen(function* () {
      const { source, tools } = input
      const mode = cellMode(input, snapshot, fingerprint)

      const worker = yield* Scope.provide(scope)(
        openCellWorker(
          { wasm, source, tools, ...mode },
          workers,
          cell.threadId,
          cell.output,
          (outcome) => {
            cell.workerShutdown = outcome
          },
        ),
      )

      const { call, replay } = cellCalls(cell, input, scope)

      while (true) {
        const message = yield* worker.receive

        switch (message._tag) {
          case 'Call': {
            const sendResult = (result: ReturnType<typeof nestedResult>) =>
              worker.send({ _tag: 'Result', id: message.id, result })

            yield* call(message, sendResult)

            break
          }
          case 'Done':
            if (message.checkpoint && (!allowCheckpoint(input) || message.writes)) {
              return { _tag: 'Failed', message: 'Unexpected cell checkpoint.' }
            }

            if (replay && !replay.complete(message)) {
              return {
                _tag: 'Failed',
                message: 'Expected all recorded reads and no writes.',
              }
            }

            return message
          case 'Error':
            return { ...message, _tag: 'Failed' }
        }
      }
    }),
  )
