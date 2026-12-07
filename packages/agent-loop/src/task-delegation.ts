import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RunId, ToolCallId } from '@harness/contracts/ids'
import type { RunFailure, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Context, Effect, Layer, Option, Schema } from 'effect'

import { isQueuedInput } from './thread-projections.ts'
import { projectOpenTasks, projectRunTasks, projectThreadRun } from './thread-status.ts'
import type { DelegatedTask, OpenTask, WorkerCall } from './thread-status.ts'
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
    'Delegate one task to a worker agent and wait for its reply. The worker starts without this conversation, in the same working directory. The result names the worker. It holds the final message of the worker, or a question that the worker asks before it continues. Answer a question with message_worker. Call delegate several times in one response to run tasks in parallel.',
  inputSchema: DelegateArguments,
})

const MessageArguments = Schema.Struct({
  worker: Schema.String.annotate({
    description: 'The worker ID from a delegate or message_worker result.',
  }),
  text: Schema.String.annotate({
    description: 'The answer, the instruction, or the new task for the worker.',
  }),
})

export const messageWorkerTool = toolDefinition({
  name: 'message_worker',
  description:
    'Send text to one of your workers and wait for its reply. A worker that asked a question takes the text as the answer. A worker that finished takes it as a new task and keeps its conversation. The result has the form of a delegate result. If the answer to a worker question does not follow from the task or from the instructions of the user, call ask first.',
  inputSchema: MessageArguments,
})

const decodeDelegate = Schema.decodeUnknownOption(DelegateArguments, {
  onExcessProperty: 'error',
})

const decodeMessage = Schema.decodeUnknownOption(MessageArguments, {
  onExcessProperty: 'error',
})

export const decodeTask = (input: Schema.Json) =>
  decodeDelegate(input).pipe(
    Option.map(({ task }) => task.trim()),
    Option.filter((task) => task !== ''),
  )

export const decodeWorkerMessage = (input: Schema.Json) =>
  decodeMessage(input).pipe(
    Option.map(({ worker, text }) => ({ worker: ThreadId.make(worker.trim()), text: text.trim() })),
    Option.filter(({ worker, text }) => worker !== '' && text !== ''),
  )

export const taskInputId = (toolCallId: ToolCallId) => InputId.make(`task:${toolCallId}`)

export const messageInputId = (toolCallId: ToolCallId) => InputId.make(`message:${toolCallId}`)

export type WorkerInput = {
  readonly worker: ThreadId
  readonly inputId: InputId
  readonly text: string
}

export const workerInput = (call: WorkerCall): WorkerInput =>
  call._tag === 'TaskDelegated'
    ? { worker: call.worker, inputId: taskInputId(call.toolCallId), text: call.task }
    : { worker: call.worker, inputId: messageInputId(call.toolCallId), text: call.text }

type WorkerCallData = Extract<ThreadEventData, { _tag: 'TaskDelegated' | 'WorkerMessaged' }>

export const workerMessageEvent = (
  events: ReadonlyArray<ThreadEvent>,
  {
    runId,
    toolCallId,
    worker,
    text,
  }: { readonly runId: RunId; readonly toolCallId: ToolCallId } & Pick<
    WorkerInput,
    'worker' | 'text'
  >,
): Option.Option<WorkerCallData> => {
  if (!events.some((event) => event._tag === 'TaskDelegated' && event.worker === worker)) {
    return Option.none()
  }

  return Option.some(
    projectOpenTasks(events, runId).some(({ task }) => task.worker === worker)
      ? { _tag: 'WorkerMessaged', runId, toolCallId, worker, text }
      : { _tag: 'TaskDelegated', runId, toolCallId, worker, task: text },
  )
}

type InputTaken = Extract<ThreadEvent, { _tag: 'InputAccepted' | 'QuestionAnswered' }>

const isInputTaken = (event: ThreadEvent): event is InputTaken =>
  event._tag === 'InputAccepted' || event._tag === 'QuestionAnswered'

export const taskInputs = ({ calls }: OpenTask): ReadonlyArray<InputId> =>
  calls.map((call) => workerInput(call).inputId)

export const projectStaleWork = (
  events: ReadonlyArray<ThreadEvent>,
  live: ReadonlyArray<InputId>,
) => {
  const run = projectThreadRun(events).runId
  const taken = events.filter(isInputTaken)
  const holdsTask = taken.some(({ runId, inputId }) => runId === run && live.includes(inputId))

  const inputs = events.flatMap((event) =>
    event._tag === 'InputQueued' &&
    !live.includes(event.inputId) &&
    isQueuedInput(events, event.inputId)
      ? [event.inputId]
      : [],
  )

  return { run: holdsTask ? undefined : run, inputs }
}

type RunStop = Extract<ThreadEvent, { _tag: 'RunEnded' | 'RunCancelled' | 'RunPaused' }>

type ReplyEvent = RunStop | Extract<ThreadEvent, { _tag: 'QuestionAsked' }>

export type WorkerReply =
  | {
      readonly _tag: 'Asked'
      readonly question: string
      readonly options: ReadonlyArray<string>
      readonly outcome: ToolOutcome
    }
  | { readonly _tag: 'Stopped'; readonly outcome: ToolOutcome }

const isReplyEvent = (event: ThreadEvent): event is ReplyEvent =>
  event._tag === 'QuestionAsked' ||
  event._tag === 'RunEnded' ||
  event._tag === 'RunCancelled' ||
  event._tag === 'RunPaused'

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

const questionText = (worker: ThreadId, question: string, options: ReadonlyArray<string>) =>
  [
    `Worker ${worker} asks:`,
    question,
    ...(options.length === 0
      ? []
      : [['Options:', ...options.map((option) => `- ${option}`)].join('\n')]),
  ].join('\n\n')

const stopOutcome = (
  worker: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  stop: RunStop,
): ToolOutcome => {
  if (stop._tag === 'RunCancelled') {
    return { _tag: 'Failed', message: `Worker ${worker} was cancelled before it finished.` }
  }

  if (stop._tag === 'RunPaused') {
    return { _tag: 'Failed', message: `Worker ${worker} stopped: ${stop.message}` }
  }

  if (stop.failure !== undefined) {
    return { _tag: 'Failed', message: `Worker ${worker} failed: ${stop.failure.message}` }
  }

  const text = lastAssistantText(events, stop.runId)

  return {
    _tag: 'Completed',
    content:
      text === undefined
        ? `Worker ${worker} finished without a final message.`
        : `Worker ${worker} finished:\n\n${text}`,
  }
}

export const projectWorkerReply = (
  events: ReadonlyArray<ThreadEvent>,
  { worker, inputId }: Pick<WorkerInput, 'worker' | 'inputId'>,
): Option.Option<WorkerReply> => {
  const taken = events.find(
    (event): event is InputTaken => isInputTaken(event) && event.inputId === inputId,
  )

  if (taken === undefined) {
    return Option.none()
  }

  const later = events.slice(events.indexOf(taken) + 1)

  const settled = new Set(
    later.flatMap((event) =>
      event._tag === 'ToolCallFinished' && event.runId === taken.runId && !event.nested
        ? [event.toolCallId]
        : [],
    ),
  )

  const reply = later.find(
    (event): event is ReplyEvent =>
      isReplyEvent(event) &&
      event.runId === taken.runId &&
      !(event._tag === 'QuestionAsked' && settled.has(event.toolCallId)),
  )

  if (reply === undefined) {
    return Option.none()
  }

  if (reply._tag === 'QuestionAsked') {
    const { question, options } = reply

    return Option.some({
      _tag: 'Asked',
      question,
      options,
      outcome: { _tag: 'Completed', content: questionText(worker, question, options) },
    })
  }

  return Option.some({
    _tag: 'Stopped',
    outcome: stopOutcome(worker, later.slice(0, later.indexOf(reply)), reply),
  })
}

const beforeResponseTags = new Set<ThreadEvent['_tag']>([
  'InputQueued',
  'InputAccepted',
  'InputWithdrawn',
  'QuestionAnswered',
  'ProviderAccountBound',
  'HistoryCompacted',
])

export const awaitsTaskContinuation = (events: ReadonlyArray<ThreadEvent>) => {
  const answered = new Set(
    events.flatMap((event) => (event._tag === 'QuestionAnswered' ? [event.toolCallId] : [])),
  )

  const index = events.findLastIndex(
    (event) =>
      !beforeResponseTags.has(event._tag) &&
      !(event._tag === 'ToolCallFinished' && answered.has(event.toolCallId)),
  )

  const last = events[index]
  const reply = events[index - 1]

  return (
    last?._tag === 'ToolCallFinished' &&
    (reply?._tag === 'TaskFinished' || reply?._tag === 'TaskAsked') &&
    reply.runId === last.runId
  )
}

export const projectStoppedTasks = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
): ReadonlyArray<WorkerInput> =>
  projectRunTasks(events, runId).closed.flatMap(({ calls, closedAt }) => {
    const result = events[closedAt + 1]

    const replied =
      result?._tag === 'ToolCallFinished' &&
      result.runId === runId &&
      result.outcome._tag !== 'Cancelled'

    return replied ? [] : calls.map(workerInput)
  })

export const closeOpenTasks = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
): ReadonlyArray<ThreadEventData> =>
  projectOpenTasks(events, runId).flatMap(({ task, pending }): ReadonlyArray<ThreadEventData> => [
    { _tag: 'TaskFinished', runId, toolCallId: task.toolCallId },
    ...(pending
      ? [
          {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId: pending.toolCallId,
            outcome: { _tag: 'Cancelled' },
          } as const,
        ]
      : []),
  ])

export const recordRunEnd = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  failure?: RunFailure,
) =>
  Effect.flatMap(store.read(threadId), (events) =>
    store.appendBatch(threadId, [
      ...closeOpenTasks(events, runId),
      failure ? { _tag: 'RunEnded', runId, failure } : { _tag: 'RunEnded', runId },
    ]),
  )

const replyEvents = (
  { runId, toolCallId }: DelegatedTask,
  call: WorkerCall,
  reply: WorkerReply,
  outcome: ToolOutcome,
): ReadonlyArray<ThreadEventData> => [
  reply._tag === 'Asked'
    ? { _tag: 'TaskAsked', runId, toolCallId, question: reply.question, options: reply.options }
    : { _tag: 'TaskFinished', runId, toolCallId },
  { _tag: 'ToolCallFinished', runId, toolCallId: call.toolCallId, outcome },
]

export const collectWorkerReplies = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  history: ReadonlyArray<ThreadEvent>,
  project: ToolOutcomeProjection,
) {
  const collected = yield* Effect.forEach(projectOpenTasks(history), ({ task, pending }) =>
    Effect.gen(function* () {
      if (pending === undefined) {
        return []
      }

      const reply = projectWorkerReply(yield* store.read(pending.worker), workerInput(pending))

      if (Option.isNone(reply)) {
        return []
      }

      const outcome = yield* project(reply.value.outcome, {
        threadId,
        runId: pending.runId,
        toolCallId: pending.toolCallId,
      })

      return yield* store.appendBatch(threadId, replyEvents(task, pending, reply.value, outcome))
    }),
  )

  return collected.flat()
})
