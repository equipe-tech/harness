import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Deferred, Effect, Exit, Option, TxReentrantLock } from 'effect'
import type { Schema } from 'effect'

import type { ThreadStore } from './thread-store.ts'
import type {
  ToolCallIdentity,
  ToolFailure,
  ToolLockMode,
  ToolRegistry,
  ToolWorkingDirectory,
} from './tool-registry.ts'

export type ToolInvocation = {
  readonly toolCallId: ToolCallIdentity['toolCallId']
  readonly name: string
  readonly arguments: Schema.Json
}

export type ToolOutcomeProjection = (
  outcome: ToolOutcome,
  identity: ToolCallIdentity,
) => Effect.Effect<ToolOutcome>

type ToolRun = {
  readonly id: RunId
  readonly lock: TxReentrantLock.TxReentrantLock
  readonly cancel: Deferred.Deferred<void>
}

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
) => {
  const runTool = Effect.fnUntraced(function* (
    identity: ToolCallIdentity,
    run: ToolRun,
    call: ToolInvocation,
    stop: Deferred.Deferred<void>,
  ) {
    const { threadId, runId, toolCallId } = identity
    const cancelled: ToolOutcome = { _tag: 'Cancelled' }

    const cancel = Deferred.await(run.cancel)

    if (Deferred.isDoneUnsafe(run.cancel)) {
      return cancelled
    }

    const tool = registry.get(call.name)

    if (Option.isNone(tool)) {
      return { _tag: 'Failed', message: `Unknown tool: ${call.name}` } satisfies ToolOutcome
    }

    let yielding = false

    const work = tool.value.prepare(call.arguments).pipe(
      Effect.flatMap((invoke) => {
        const started = store.append(threadId, { _tag: 'ToolCallStarted', runId, toolCallId })

        const execution = started.pipe(
          Effect.andThen(Effect.suspend(() => directories.forThread(threadId))),
          Effect.flatMap((workingDirectory): Effect.Effect<ToolOutcome, ToolFailure> => {
            if (Deferred.isDoneUnsafe(run.cancel)) {
              return Effect.succeed(cancelled)
            }

            yielding = tool.value.yieldOnStop === true

            const context = { ...identity, workingDirectory }

            const yieldRequested = yielding
              ? Effect.raceFirst(cancel, Deferred.await(stop))
              : undefined

            return Effect.map(invoke(context, yieldRequested), (content) => ({
              _tag: 'Completed',
              content,
            }))
          }),
        )

        return withToolLock(tool.value.lockMode, run.lock, execution)
      }),
      Effect.catchTag('ToolFailure', ({ message }) =>
        Effect.succeed<ToolOutcome>({ _tag: 'Failed', message }),
      ),
      Effect.catchDefect(() =>
        Effect.succeed<ToolOutcome>({ _tag: 'Failed', message: 'Tool execution failed' }),
      ),
    )

    return yield* Effect.raceFirst(
      work,
      cancel.pipe(
        Effect.andThen(Effect.suspend(() => (yielding ? Effect.never : Effect.succeed(cancelled)))),
      ),
    )
  })

  return Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: ToolRun,
    call: ToolInvocation,
    project: ToolOutcomeProjection = Effect.succeed,
    stop: Deferred.Deferred<void> = run.cancel,
  ) {
    const identity = { threadId, runId: run.id, toolCallId: call.toolCallId }
    const exit = yield* Effect.exit(runTool(identity, run, call, stop))

    const outcome: ToolOutcome = Exit.isSuccess(exit)
      ? yield* project(exit.value, identity)
      : { _tag: 'Failed', message: 'Tool execution failed' }

    yield* store.append(threadId, {
      _tag: 'ToolCallFinished',
      runId: run.id,
      toolCallId: call.toolCallId,
      outcome,
    })

    yield* exit

    return outcome
  })
}
