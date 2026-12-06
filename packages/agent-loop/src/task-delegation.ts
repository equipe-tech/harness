import { InputId } from '@harness/contracts/ids'
import type { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Context, Effect, Layer, Option, Schema } from 'effect'

import { projectPendingTasks } from './thread-status.ts'
import type { PendingTask } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import { toolDefinition } from './tool-registry.ts'

export const defaultTaskLimit = 8

export class TaskDelegation extends Context.Service<
  TaskDelegation,
  { readonly taskLimit: number }
>()('@harness/agent-loop/TaskDelegation') {
  static readonly layer = (taskLimit = defaultTaskLimit) =>
    Layer.succeed(TaskDelegation, { taskLimit })
}

const DelegateArguments = Schema.Struct({
  task: Schema.String.annotate({
    description:
      'What the worker must do. State the goal, the relevant files, and the result to return.',
  }),
})

export const delegateTool = toolDefinition({
  name: 'delegate',
  description:
    'Delegate one task to a worker agent and wait for its result. The worker starts without this conversation, in the same working directory. Its final message returns as the result. Call delegate several times in one response to run tasks in parallel.',
  inputSchema: DelegateArguments,
})

const decodeArguments = Schema.decodeUnknownOption(DelegateArguments, {
  onExcessProperty: 'error',
})

export const decodeTask = (input: Schema.Json) =>
  decodeArguments(input).pipe(
    Option.map(({ task }) => task.trim()),
    Option.filter((task) => task !== ''),
  )

export const taskInputId = (toolCallId: ToolCallId) => InputId.make(`task:${toolCallId}`)

const lastAssistantText = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const last = events.findLast(
    (event) =>
      event._tag === 'ItemCompleted' &&
      event.runId === runId &&
      event.item._tag === 'AssistantText',
  )

  if (last?._tag !== 'ItemCompleted') {
    return undefined
  }

  return events
    .flatMap((event) =>
      event._tag === 'ItemCompleted' &&
      event.responseId === last.responseId &&
      event.item._tag === 'AssistantText'
        ? [event.item.text]
        : [],
    )
    .join('\n\n')
}

export const projectTaskRun = (
  events: ReadonlyArray<ThreadEvent>,
  inputId: InputId,
): Option.Option<RunId> =>
  Option.fromUndefinedOr(
    events.find(
      (event): event is Extract<ThreadEvent, { _tag: 'InputAccepted' }> =>
        event._tag === 'InputAccepted' && event.inputId === inputId,
    )?.runId,
  )

export const projectTaskResult = (
  events: ReadonlyArray<ThreadEvent>,
  inputId: InputId,
): Option.Option<ToolOutcome> => {
  const run = projectTaskRun(events, inputId)

  if (Option.isNone(run)) {
    return Option.none()
  }

  const runId = run.value

  const first = events.find(
    (event): event is Extract<ThreadEvent, { _tag: 'RunEnded' | 'RunCancelled' | 'RunPaused' }> =>
      (event._tag === 'RunEnded' || event._tag === 'RunCancelled' || event._tag === 'RunPaused') &&
      event.runId === runId,
  )

  if (first === undefined) {
    return Option.none()
  }

  return Option.some(taskOutcome(events.slice(0, events.indexOf(first)), first))
}

const taskOutcome = (
  events: ReadonlyArray<ThreadEvent>,
  end: Extract<ThreadEvent, { _tag: 'RunEnded' | 'RunCancelled' | 'RunPaused' }>,
): ToolOutcome => {
  if (end._tag === 'RunCancelled') {
    return { _tag: 'Failed', message: 'The worker run was cancelled before it finished.' }
  }

  if (end._tag === 'RunPaused') {
    return { _tag: 'Failed', message: `The worker stopped: ${end.message}` }
  }

  if (end.failure !== undefined) {
    return { _tag: 'Failed', message: `The worker failed: ${end.failure.message}` }
  }

  return {
    _tag: 'Completed',
    content: lastAssistantText(events, end.runId) ?? 'The worker finished without a final message.',
  }
}

export const awaitsTaskContinuation = (events: ReadonlyArray<ThreadEvent>) => {
  const last = events.at(-1)
  const finished = events.at(-2)

  return (
    last?._tag === 'ToolCallFinished' &&
    finished?._tag === 'TaskFinished' &&
    finished.toolCallId === last.toolCallId
  )
}

export const projectCancelledTasks = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
): ReadonlyArray<PendingTask> => {
  const cancelled = new Set(
    events.flatMap((event) =>
      event._tag === 'ToolCallFinished' &&
      event.runId === runId &&
      event.outcome._tag === 'Cancelled'
        ? [event.toolCallId]
        : [],
    ),
  )

  return events.filter(
    (event): event is PendingTask =>
      event._tag === 'TaskDelegated' && event.runId === runId && cancelled.has(event.toolCallId),
  )
}

export const taskFinishEvents = (
  { runId, toolCallId }: Pick<PendingTask, 'runId' | 'toolCallId'>,
  outcome: ToolOutcome,
): ReadonlyArray<ThreadEventData> => [
  { _tag: 'TaskFinished', runId, toolCallId },
  { _tag: 'ToolCallFinished', runId, toolCallId, outcome },
]

export const collectTaskResults = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  history: ReadonlyArray<ThreadEvent>,
  project: ToolOutcomeProjection,
) {
  const collected = yield* Effect.forEach(projectPendingTasks(history), (task) =>
    Effect.gen(function* () {
      const worker = yield* store.read(task.worker)
      const result = projectTaskResult(worker, taskInputId(task.toolCallId))

      if (Option.isNone(result)) {
        return []
      }

      const { runId, toolCallId } = task
      const outcome = yield* project(result.value, { threadId, runId, toolCallId })

      return yield* store.appendBatch(threadId, taskFinishEvents(task, outcome))
    }),
  )

  return collected.flat()
})
