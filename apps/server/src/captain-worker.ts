import type { OpenTask, WorkerCall } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Option } from 'effect'
import type { Layer } from 'effect'

import { hasCaptainRole } from './captain-access.ts'
import type { ThreadLookup } from './thread-lookup.ts'

export const captainRefusesWorker = Effect.fnUntraced(function* (
  stored: ThreadLookup,
  coordinator: ThreadId,
  { task }: OpenTask,
) {
  const parent = yield* stored(coordinator)

  if (!Option.exists(parent, hasCaptainRole)) {
    return false
  }

  const worker = yield* stored(task.worker)

  return Option.isSome(worker) ? !worker.value.readOnly : task.role?.readOnly !== true
})

export const refuseCaptainWorker = <E>(
  store: Layer.Layer<ThreadStore, E>,
  coordinator: ThreadId,
  { task }: OpenTask,
  call: WorkerCall,
) =>
  Effect.flatMap(ThreadStore, (history) =>
    history.appendBatch(coordinator, [
      { _tag: 'TaskFinished', runId: call.runId, toolCallId: task.toolCallId },
      {
        _tag: 'ToolCallFinished',
        runId: call.runId,
        toolCallId: call.toolCallId,
        outcome: { _tag: 'Failed', message: 'A captain can only delegate to read-only workers.' },
      },
    ]),
  ).pipe(Effect.provide(store), Effect.as('Replied' as const))
