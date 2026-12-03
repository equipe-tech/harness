import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Deferred, Effect, Exit, Option, TxReentrantLock } from 'effect'

import type { ResponseItem } from './thread-projections.ts'
import type { ThreadStore } from './thread-store.ts'
import { limitToolOutput } from './tool-output.ts'
import type { ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'

type ToolCall = Extract<ResponseItem, { _tag: 'ToolCall' }>

type ToolRun = {
  readonly id: RunId
  readonly lock: TxReentrantLock.TxReentrantLock
  readonly cancel: Deferred.Deferred<void>
}

export const makeToolPipeline = (
  store: typeof ThreadStore.Service,
  registry: typeof ToolRegistry.Service,
  directories: typeof ToolWorkingDirectory.Service,
) => {
  const runTool = Effect.fnUntraced(function* (threadId: ThreadId, run: ToolRun, call: ToolCall) {
    const tool = registry.get(call.name)

    if (Option.isNone(tool)) {
      return yield* limitToolOutput({ _tag: 'Failed', message: `Unknown tool: ${call.name}` })
    }

    const execute = tool.value.prepare(call.arguments).pipe(
      Effect.flatMap((invoke) => {
        const started = store.append(threadId, {
          _tag: 'ToolCallStarted',
          runId: run.id,
          toolCallId: call.toolCallId,
        })

        const work = started.pipe(
          Effect.andThen(
            Effect.suspend(() => invoke({ workingDirectory: directories.forThread(threadId) })),
          ),
        )

        return tool.value.parallel
          ? TxReentrantLock.withReadLock(run.lock, work)
          : TxReentrantLock.withWriteLock(run.lock, work)
      }),
      Effect.flatMap((content) => limitToolOutput({ _tag: 'Completed', content })),
      Effect.catchTag('ToolFailure', ({ message }) => limitToolOutput({ _tag: 'Failed', message })),
      Effect.catchDefect(() =>
        limitToolOutput({ _tag: 'Failed', message: 'Tool execution failed' }),
      ),
    )

    return yield* execute
  })

  return Effect.fnUntraced(function* (threadId: ThreadId, run: ToolRun, call: ToolCall) {
    const cancelled: ToolOutcome = { _tag: 'Cancelled' }

    const exit = yield* Effect.exit(
      Deferred.isDoneUnsafe(run.cancel)
        ? Effect.succeed(cancelled)
        : Effect.raceFirst(
            runTool(threadId, run, call),
            Deferred.await(run.cancel).pipe(Effect.as(cancelled)),
          ),
    )

    const outcome: ToolOutcome = Exit.isSuccess(exit)
      ? exit.value
      : { _tag: 'Failed', message: 'Tool execution failed' }

    yield* store.append(threadId, {
      _tag: 'ToolCallFinished',
      runId: run.id,
      toolCallId: call.toolCallId,
      outcome,
    })

    return yield* exit
  }, Effect.asVoid)
}
