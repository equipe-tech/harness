import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Deferred, Effect, Exit, Option, TxReentrantLock } from 'effect'
import type { Schema } from 'effect'

import type { ThreadStore } from './thread-store.ts'
import type {
  ToolCallIdentity,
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
  ) {
    const { threadId, runId, toolCallId } = identity
    const tool = registry.get(call.name)

    if (Option.isNone(tool)) {
      return { _tag: 'Failed', message: `Unknown tool: ${call.name}` } satisfies ToolOutcome
    }

    return yield* tool.value.prepare(call.arguments).pipe(
      Effect.flatMap((invoke) => {
        const started = store.append(threadId, { _tag: 'ToolCallStarted', runId, toolCallId })

        const work = started.pipe(
          Effect.andThen(Effect.suspend(() => directories.forThread(threadId))),
          Effect.flatMap((workingDirectory) => invoke({ ...identity, workingDirectory })),
        )

        return withToolLock(tool.value.lockMode, run.lock, work)
      }),
      Effect.map((content): ToolOutcome => ({ _tag: 'Completed', content })),
      Effect.catchTag('ToolFailure', ({ message }) =>
        Effect.succeed<ToolOutcome>({ _tag: 'Failed', message }),
      ),
      Effect.catchDefect(() =>
        Effect.succeed<ToolOutcome>({ _tag: 'Failed', message: 'Tool execution failed' }),
      ),
    )
  })

  return Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: ToolRun,
    call: ToolInvocation,
    project: ToolOutcomeProjection = Effect.succeed,
  ) {
    const cancelled: ToolOutcome = { _tag: 'Cancelled' }
    const identity = { threadId, runId: run.id, toolCallId: call.toolCallId }

    const exit = yield* Effect.exit(
      Deferred.isDoneUnsafe(run.cancel)
        ? Effect.succeed(cancelled)
        : Effect.raceFirst(
            runTool(identity, run, call),
            Deferred.await(run.cancel).pipe(Effect.as(cancelled)),
          ),
    )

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
