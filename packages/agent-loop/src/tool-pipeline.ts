import type { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { CellDelivery, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome, TurnItem } from '@harness/contracts/turn-item'
import { Cause, Deferred, Effect, Exit, Option, TxReentrantLock } from 'effect'
import type { Schema, Semaphore } from 'effect'

import type { AppendGuard } from './database-protocol.ts'
import { captureOutput } from './retained-output.ts'
import { ThreadStoreError } from './thread-store-error.ts'
import type { ThreadStore } from './thread-store.ts'
import { RetainToolOutput } from './tool-output.ts'
import { ToolStopped } from './tool-registry.ts'
import type {
  Tool,
  ToolCallIdentity,
  ToolFailure,
  ToolLockMode,
  ToolRegistry,
  ToolStop,
  ToolStopReason,
  ToolWorkingDirectory,
} from './tool-registry.ts'

export type ToolInvocation = {
  readonly toolCallId: ToolCallIdentity['toolCallId']
  readonly name: string
  readonly arguments: Schema.Json
  readonly nested?: ToolCallIdentity['nested']
}

export type ToolOutcomeProjection = (
  outcome: ToolOutcome,
  identity: ToolCallIdentity,
) => Effect.Effect<ToolOutcome>

export const settleToolCall = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  project: ToolOutcomeProjection,
  identity: ToolCallIdentity,
  reply: ToolOutcome,
  closing: ReadonlyArray<ThreadEventData> = [],
  guard?: AppendGuard,
) {
  const { threadId, runId, toolCallId } = identity
  const output = captureOutput()

  const outcome = yield* project(reply, identity).pipe(
    Effect.provideService(RetainToolOutput, output.retain),
  )

  return yield* store.appendBatch(
    threadId,
    [...closing, { _tag: 'ToolCallFinished', runId, toolCallId, outcome }],
    output.forOutcome(outcome),
    guard,
  )
})

type DirectCall = Extract<TurnItem, { _tag: 'ToolCall' }>

type PreparedCall = Effect.Success<ReturnType<Tool['prepare']>>

type ToolRun = {
  readonly id: RunId
  readonly lock: TxReentrantLock.TxReentrantLock
  readonly cancel: Deferred.Deferred<void>
}

const interrupted = (tool: Tool, stop: Deferred.Deferred<void>) =>
  tool.yieldOnStop && Deferred.isDoneUnsafe(stop)

const withToolLock = <A, E>(
  mode: ToolLockMode,
  lock: TxReentrantLock.TxReentrantLock,
  work: Effect.Effect<A, E>,
) => {
  switch (mode) {
    case 'shared':
      return TxReentrantLock.withReadLock(lock, work)
    case 'exclusive':
      return TxReentrantLock.withWriteLock(lock, work)
    case 'none':
      return work
  }
}

export const makeToolPipeline = (
  store: typeof ThreadStore.Service,
  registry: typeof ToolRegistry.Service,
  directories: typeof ToolWorkingDirectory.Service,
  unavailable?: (name: string) => string | undefined,
  worker = false,
) => {
  const runTool = Effect.fnUntraced(function* (
    identity: ToolCallIdentity,
    run: ToolRun,
    call: ToolInvocation,
    stop: Deferred.Deferred<void>,
    onDiscard: (discard: Effect.Effect<void>) => void,
    deliverCell: (delivery: CellDelivery) => void,
    opened?: PreparedCall,
  ) {
    const { threadId, runId, toolCallId } = identity
    const cancelled: ToolOutcome = { _tag: 'Cancelled' }

    const cancel = Deferred.await(run.cancel).pipe(Effect.as<ToolStopReason>('Cancel'))

    if (Deferred.isDoneUnsafe(run.cancel)) {
      return cancelled
    }

    const tool = registry.get(call.name)

    if (Option.isNone(tool)) {
      return {
        _tag: 'Failed',
        message: unavailable?.(call.name) ?? `Unknown tool: ${call.name}`,
      } satisfies ToolOutcome
    }

    if (!identity.nested && interrupted(tool.value, stop)) {
      return cancelled
    }

    const stopReason = () =>
      Deferred.isDoneUnsafe(run.cancel)
        ? 'Cancel'
        : Deferred.isDoneUnsafe(stop)
          ? 'Interrupt'
          : undefined

    const requested = tool.value.yieldOnStop
      ? Effect.raceFirst(
          cancel,
          Deferred.await(stop).pipe(Effect.map(() => stopReason() ?? 'Interrupt')),
        )
      : cancel

    let committed = false

    const control: ToolStop | undefined = tool.value.yieldOnStop
      ? {
          requested,
          deliverCell,
          commit: <A, E>(
            start: () => Effect.Effect<A, E>,
            discard?: (value: A) => Effect.Effect<void>,
          ) =>
            Effect.uninterruptible(
              Effect.gen(function* () {
                const reason = stopReason()

                if (reason) {
                  return yield* new ToolStopped({ reason })
                }

                committed = true

                const value = yield* start()

                if (discard) {
                  onDiscard(discard(value))
                }

                return value
              }),
            ),
        }
      : undefined

    const prepared = opened
      ? Effect.succeed(opened)
      : Effect.suspend(() => tool.value.prepare(call.arguments, identity.nested !== undefined))

    const work = prepared.pipe(
      Effect.flatMap((invoke) => {
        const started =
          opened || identity.nested
            ? Effect.void
            : store.append(threadId, { _tag: 'ToolCallStarted', runId, toolCallId })

        const execution = started.pipe(
          Effect.andThen(Effect.suspend(() => directories.forThread(threadId))),
          Effect.flatMap(
            (workingDirectory): Effect.Effect<ToolOutcome, ToolFailure | ToolStopped> => {
              if (Deferred.isDoneUnsafe(run.cancel) || (control && stopReason())) {
                return Effect.succeed(cancelled)
              }

              const context = { ...identity, workingDirectory, worker }

              return Effect.map(invoke.run(context, control), (content) => ({
                _tag: 'Completed',
                content,
              }))
            },
          ),
        )

        return withToolLock(invoke.lockMode, run.lock, execution)
      }),
      Effect.catchTag('ToolStopped', () => Effect.succeed(cancelled)),
      Effect.catchTag('ToolFailure', ({ message }) =>
        Effect.succeed<ToolOutcome>({ _tag: 'Failed', message }),
      ),
      Effect.catchDefect(() =>
        Effect.succeed<ToolOutcome>({ _tag: 'Failed', message: 'Tool execution failed' }),
      ),
    )

    return yield* Effect.raceFirst(
      work,
      requested.pipe(
        Effect.andThen(
          Effect.suspend(() => (committed ? Effect.never : Effect.succeed(cancelled))),
        ),
      ),
    )
  })

  const dispatch = (
    threadId: ThreadId,
    run: ToolRun,
    call: ToolInvocation,
    project?: ToolOutcomeProjection,
    stop: Deferred.Deferred<void> = run.cancel,
    opened?: PreparedCall,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { toolCallId, nested } = call
        const runId = run.id
        const topLevel = { threadId, runId, toolCallId }
        const output = captureOutput()

        const identity = nested ? { ...topLevel, nested } : topLevel

        let discard = Effect.void
        let cellDelivery: CellDelivery | undefined

        if (nested) {
          yield* store.append(threadId, {
            _tag: 'ToolCallStarted',
            runId,
            toolCallId,
            nested: { ...nested, name: call.name, arguments: call.arguments },
          })
        }

        return yield* Effect.gen(function* () {
          const exit = yield* Effect.exit(
            restore(
              runTool(
                identity,
                run,
                call,
                stop,
                (release) => {
                  discard = release
                },
                (delivery) => {
                  cellDelivery = delivery
                },
                opened,
              ),
            ),
          )

          const outcome: ToolOutcome = Exit.isFailure(exit)
            ? Cause.hasInterruptsOnly(exit.cause)
              ? { _tag: 'Cancelled' }
              : { _tag: 'Failed', message: 'Tool execution failed' }
            : project
              ? yield* project(exit.value, identity)
              : exit.value

          const finished = {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId,
            outcome,
            ...(cellDelivery && Exit.isSuccess(exit) && { cellDelivery }),
          } as const

          yield* Effect.annotateCurrentSpan('outcome', outcome._tag)

          yield* store.append(
            threadId,
            nested ? { ...finished, nested } : finished,
            output.forOutcome(outcome),
          )

          if (outcome._tag === 'Completed') {
            discard = Effect.void
          }

          yield* exit

          return outcome
        }).pipe(
          Effect.provideService(RetainToolOutput, nested ? undefined : output.retain),
          Effect.ensuring(Effect.suspend(() => discard)),
        )
      }),
    ).pipe(
      Effect.withSpan('ToolPipeline.call', {
        attributes: {
          tool: call.name,
          threadId,
          runId: run.id,
          toolCallId: call.toolCallId,
          nested: call.nested !== undefined,
        },
      }),
    )

  const execute = (
    threadId: ThreadId,
    run: ToolRun,
    call: ToolInvocation,
    project?: ToolOutcomeProjection,
    stop?: Deferred.Deferred<void>,
  ) => dispatch(threadId, run, call, project, stop)

  const open = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: ToolRun,
    item: DirectCall,
    responseId: ResponseId,
    project: ToolOutcomeProjection,
    stop: Deferred.Deferred<void>,
    gate: Semaphore.Semaphore,
  ) {
    const { toolCallId, name, arguments: args } = item
    const call = { toolCallId, name, arguments: args }
    const closed = { _tag: 'ItemCompleted', runId: run.id, responseId, item } as const
    const tool = Option.getOrUndefined(registry.get(name))
    const prepared = tool?.prepare.immediate?.(args)

    if (tool && prepared && Option.isSome(prepared) && prepared.value.lockMode === 'none') {
      const saved = yield* gate.withPermit(
        Effect.suspend(() =>
          Deferred.isDoneUnsafe(run.cancel) || interrupted(tool, stop)
            ? Effect.succeed(undefined)
            : store.appendBatch(threadId, [
                closed,
                { _tag: 'ToolCallStarted', runId: run.id, toolCallId },
              ]),
        ),
      )

      if (saved !== undefined) {
        if (saved.length !== 2) {
          return yield* new ThreadStoreError({
            operation: 'append',
            cause: 'Incomplete tool opening',
          })
        }

        return dispatch(threadId, run, call, project, stop, prepared.value)
      }
    }

    yield* store.append(threadId, closed)

    return execute(threadId, run, call, project, stop)
  })

  return { execute, open }
}
