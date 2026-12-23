import { ThreadId } from '@harness/contracts/ids'
import type { RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Deferred, Effect, Option, Schema } from 'effect'

import type { AppendGuard } from './database-protocol.ts'
import { captureOutput } from './retained-output.ts'
import { inputRun } from './run-cancellation.ts'
import { isolatedTask } from './task-checkouts.ts'
import type { TaskCheckouts } from './task-checkouts.ts'
import {
  closeTask,
  lastAssistantText,
  projectCallReply,
  taskInputs,
  unknownWorker,
} from './task-delegation.ts'
import { projectOpenTasks } from './thread-status.ts'
import type { OpenTask } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'
import { RetainToolOutput } from './tool-output.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import { toolDefinition } from './tool-registry.ts'

const StopArguments = Schema.Struct({
  worker: Schema.String.annotate({
    description:
      'The worker ID from a delegate or message_worker result, or from a worker that the user mentions.',
  }),
})

export const stopWorkerTool = toolDefinition({
  name: 'stop_worker',
  description:
    'Stop one of your workers and close its open task. Your other workers keep running. Use it when a task is wrong or no longer needed. The result holds the unfinished last message of the worker. The worker keeps its conversation, and message_worker then gives it a new task.',
  inputSchema: StopArguments,
})

const decodeStop = Schema.decodeUnknownOption(StopArguments, { onExcessProperty: 'error' })

export const decodeStopTarget = (input: Schema.Json) =>
  decodeStop(input).pipe(
    Option.map(({ worker }) => worker.trim()),
    Option.filter((worker) => worker !== ''),
    Option.map((worker) => ThreadId.make(worker)),
  )

const runStops = ['RunEnded', 'RunCancelled', 'RunPaused'] as const

const unfinishedText = (events: ReadonlyArray<ThreadEvent>, task: OpenTask) => {
  const run = taskInputs(task)
    .flatMap((inputId) => Option.toArray(inputRun(events, inputId)))
    .at(-1)

  return run === undefined ? undefined : lastAssistantText(events, run)
}

const stopRequested = (
  worker: ThreadId,
  text: string | undefined,
  checkout: string | undefined,
) => {
  const stopping = `Stop requested for worker ${worker}. Its task is closed. The worker may still finish an operation that is already running`
  const next = 'Call message_worker to give it a new task. It keeps its history.'

  return [
    checkout === undefined
      ? `${stopping}, and it can share your working directory, so check the files before you rely on them. ${next}`
      : `${stopping}. ${checkout}\n\n${next}`,
    text === undefined
      ? 'It wrote no message for this task.'
      : `Unfinished last message of the worker:\n\n${text}`,
  ].join('\n\n')
}

type StopCall = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly toolCallId: ToolCallId
  readonly worker: ThreadId
  readonly cancel: Deferred.Deferred<void>
  readonly checkouts?: TaskCheckouts | undefined
}

export const commitWorkerStop = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  project: ToolOutcomeProjection,
  { threadId, runId, toolCallId, worker, cancel, checkouts }: StopCall,
) {
  const record = Effect.fnUntraced(function* (
    outcome: ToolOutcome,
    closing: ReadonlyArray<ThreadEventData> = [],
    unless?: AppendGuard,
  ) {
    const output = captureOutput()

    const projected = yield* project(outcome, { threadId, runId, toolCallId }).pipe(
      Effect.provideService(RetainToolOutput, output.retain),
    )

    const saved = yield* store.appendBatch(
      threadId,
      [...closing, { _tag: 'ToolCallFinished', runId, toolCallId, outcome: projected }],
      output.forOutcome(projected),
      unless,
    )

    return saved.length > 0
  })

  if (Deferred.isDoneUnsafe(cancel)) {
    yield* record({ _tag: 'Cancelled' })

    return false
  }

  const history = yield* store.readForRun(threadId)

  if (!history.some((event) => event._tag === 'TaskDelegated' && event.worker === worker)) {
    yield* record({ _tag: 'Failed', message: unknownWorker(worker) })

    return false
  }

  const open = projectOpenTasks(history, runId).find(({ task }) => task.worker === worker)

  if (open === undefined) {
    yield* record({
      _tag: 'Failed',
      message: `Worker ${worker} has no open task, so nothing was stopped. Call message_worker to give it a new task.`,
    })

    return false
  }

  const close = Effect.fnUntraced(function* (task: OpenTask) {
    const checkout =
      open.task.isolation && checkouts
        ? yield* checkouts.describe(isolatedTask(threadId, open.task))
        : undefined

    while (true) {
      const events = yield* store.read(worker)

      const reply = task.pending && Option.getOrUndefined(projectCallReply(events, task.pending))

      if (reply?._tag === 'Stopped') {
        yield* record({
          _tag: 'Completed',
          content: `Worker ${worker} had already finished, so nothing was stopped. Its result will arrive at the original call.`,
        })

        return false
      }

      const stopped = yield* record(
        {
          _tag: 'Completed',
          content: stopRequested(worker, unfinishedText(events, task), checkout),
        },
        closeTask(runId, task),
        { threadId: worker, after: events.at(-1)?.sequence ?? 0, tags: runStops },
      )

      if (stopped) {
        return true
      }
    }
  })

  return yield* close(open)
})
