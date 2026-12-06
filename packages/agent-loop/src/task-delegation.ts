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

export const projectTaskResult = (
  events: ReadonlyArray<ThreadEvent>,
  inputId: InputId,
): Option.Option<ToolOutcome> => {
  const accepted = events.find(
    (event) => event._tag === 'InputAccepted' && event.inputId === inputId,
  )

  if (accepted?._tag !== 'InputAccepted') {
    return Option.none()
  }

  const { runId } = accepted

  const last = events.findLast(
    (event): event is Extract<ThreadEvent, { _tag: 'RunEnded' | 'RunCancelled' | 'RunPaused' }> =>
      (event._tag === 'RunEnded' || event._tag === 'RunCancelled' || event._tag === 'RunPaused') &&
      event.runId === runId,
  )

  if (last === undefined) {
    return Option.none()
  }

  if (last._tag === 'RunCancelled') {
    return Option.some({
      _tag: 'Failed',
      message: 'The worker run was cancelled before it finished.',
    })
  }

  if (last._tag === 'RunPaused') {
    return Option.some({ _tag: 'Failed', message: `The worker stopped: ${last.message}` })
  }

  if (last.failure !== undefined) {
    return Option.some({ _tag: 'Failed', message: `The worker failed: ${last.failure.message}` })
  }

  return Option.some({
    _tag: 'Completed',
    content: lastAssistantText(events, runId) ?? 'The worker finished without a final message.',
  })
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
