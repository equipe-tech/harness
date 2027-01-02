import { ThreadId } from '@harness/contracts/ids'
import type { ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option, Result } from 'effect'
import type { Deferred, Semaphore } from 'effect'

import { decodeTask, delegateToolName } from './delegate-tool.ts'
import type { ModelRequest } from './model-provider.ts'
import {
  decodeWorkerMessage,
  firstWorkerTask,
  messageWorkerTool,
  unknownWorker,
  workerMessageEvent,
} from './task-delegation.ts'
import type { ResponseItem } from './thread-projections.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import type { WorkerDelegation } from './worker-delegation.ts'
import { commitWorkerStop, decodeStopTarget, stopWorkerTool } from './worker-stop.ts'

export type RunWait = Extract<
  ThreadEventData,
  { _tag: 'QuestionAsked' | 'TaskDelegated' | 'WorkerMessaged' }
>

export type StagedCall = Extract<ResponseItem, { _tag: 'ToolCall' }>

export type CallStage = (item: StagedCall) => Effect.Effect<void, ThreadStoreError>

type WorkerCalls = {
  readonly store: ThreadStore['Service']
  readonly project: ToolOutcomeProjection
  readonly delegation: WorkerDelegation
  readonly request: ModelRequest
  readonly waits: Array<RunWait>
  readonly pendingWorkers: ReadonlySet<ThreadId>
  readonly isolated: Set<ToolCallId>
  readonly gate: Semaphore.Semaphore
  readonly cancel: Deferred.Deferred<void>
  readonly refuse: (
    toolCallId: ToolCallId,
    message: string,
  ) => Effect.Effect<void, ThreadStoreError>
}

export const workerCallStages = ({
  store,
  project,
  delegation: { taskLimit, checkouts, plan, workerRefusal },
  request,
  waits,
  pendingWorkers,
  isolated,
  gate,
  cancel,
  refuse,
}: WorkerCalls): ReadonlyArray<readonly [string, CallStage]> => {
  const pending = new Set(pendingWorkers)

  const staged = () =>
    waits.filter((wait) => wait._tag === 'TaskDelegated' || wait._tag === 'WorkerMessaged')

  const sendsTo = (worker: ThreadId) => staged().some((call) => call.worker === worker)

  const limitRefusal = taskLimit.pipe(
    Effect.map((limit) => {
      if (pending.size + staged().length < limit) {
        return undefined
      }

      const calls = limit === 1 ? '1 worker call' : `${limit} worker calls`

      return pending.size === 0
        ? `One response can make at most ${calls}. Make the rest after these return.`
        : `At most ${calls} can be pending at once. Make the rest after these return.`
    }),
    Effect.catch(({ message }) => Effect.succeed(message)),
  )

  const task = ({ toolCallId, arguments: args }: StagedCall) =>
    Effect.gen(function* () {
      const decoded = decodeTask(args)

      if (Result.isFailure(decoded)) {
        return yield* refuse(toolCallId, decoded.failure)
      }

      const overLimit = yield* limitRefusal

      if (overLimit !== undefined) {
        return yield* refuse(toolCallId, overLimit)
      }

      const planned = yield* Effect.result(plan(request, decoded.success))

      if (Result.isFailure(planned)) {
        return yield* refuse(toolCallId, planned.failure.message)
      }

      if (decoded.success.isolate) {
        isolated.add(toolCallId)
      }

      waits.push({
        _tag: 'TaskDelegated',
        runId: request.runId,
        toolCallId,
        worker: ThreadId.make(crypto.randomUUID()),
        ...planned.success,
      })
    })

  const message = ({ toolCallId, arguments: args }: StagedCall) =>
    Effect.gen(function* () {
      const decoded = decodeWorkerMessage(args)

      if (Option.isNone(decoded)) {
        return yield* refuse(
          toolCallId,
          'Message_worker requires a worker ID and a non-empty text.',
        )
      }

      const { worker } = decoded.value

      if (pending.has(worker) || sendsTo(worker)) {
        return yield* refuse(
          toolCallId,
          'A worker takes one message at a time. Send the next message after this one returns.',
        )
      }

      const overLimit = yield* limitRefusal

      if (overLimit !== undefined) {
        return yield* refuse(toolCallId, overLimit)
      }

      const events = yield* store.readForRun(request.threadId)

      const first = firstWorkerTask(events, worker)

      if (first === undefined) {
        return yield* refuse(toolCallId, unknownWorker(worker))
      }

      const refused = workerRefusal(first.role)

      if (refused !== undefined) {
        return yield* refuse(toolCallId, refused)
      }

      waits.push(
        workerMessageEvent(events, first, {
          runId: request.runId,
          toolCallId,
          ...decoded.value,
        }),
      )
    })

  const stop = ({ toolCallId, arguments: args }: StagedCall) =>
    Effect.gen(function* () {
      const target = decodeStopTarget(args)

      if (Option.isNone(target)) {
        return yield* refuse(toolCallId, 'Stop_worker requires a worker ID.')
      }

      const worker = target.value

      if (sendsTo(worker)) {
        return yield* refuse(
          toolCallId,
          'This response already sends work to that worker. Stop it in a later response.',
        )
      }

      const { threadId, runId } = request

      const closed = yield* Effect.uninterruptible(
        gate.withPermit(
          commitWorkerStop(store, project, {
            threadId,
            runId,
            toolCallId,
            worker,
            cancel,
            checkouts,
          }),
        ),
      )

      if (closed) {
        pending.delete(worker)
      }
    })

  return [
    [delegateToolName, task],
    [messageWorkerTool.name, message],
    [stopWorkerTool.name, stop],
  ]
}
