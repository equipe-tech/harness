import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RunId, ToolCallId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import type { RunFailure, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadSettings } from '@harness/contracts/thread-settings'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Context, Effect, Layer, Option, Result, Schema, SchemaIssue } from 'effect'

import { withdrawRunInterrupts } from './input-queue.ts'
import { speeds, thinkingLevels } from './model-provider.ts'
import type { ModelCapability } from './model-provider.ts'
import { isQueuedInput, submittedInput } from './thread-projections.ts'
import {
  latestResponseSequence,
  projectOpenTasks,
  projectPendingQuestion,
  projectRunTasks,
  projectThreadRun,
} from './thread-status.ts'
import type { DelegatedTask, OpenTask, WorkerCall } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import { toolDefinition } from './tool-registry.ts'

const defaultTaskLimit = 8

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
  model: Schema.optionalKey(
    Schema.String.annotate({
      description: 'The model ID for the worker. Omit it to use your model.',
    }),
  ),
  thinking: Schema.optionalKey(
    Schema.Literals(thinkingLevels).annotate({
      description:
        'The thinking level for the worker. Omit it to use your thinking level. The model must accept it.',
    }),
  ),
  speed: Schema.optionalKey(
    Schema.Literals(speeds).annotate({
      description: 'The speed for the worker. Omit it to use your speed. The model must accept it.',
    }),
  ),
})

export const delegateToolName = 'delegate'

const modelChoice = ({ id, provider, thinkingLevels, speeds }: ModelCapability) =>
  `- ${id} (${provider}). Thinking: ${thinkingLevels.join(', ')}. Speed: ${speeds.join(', ')}.`

export const delegateTool = (models: ReadonlyArray<ModelCapability>) =>
  toolDefinition({
    name: delegateToolName,
    description: [
      'Delegate one task to a worker agent and wait for its reply. The worker starts without this conversation, in the same working directory. The result names the worker. It holds the final message of the worker, or a question that the worker asks before it continues. Answer a question with message_worker. Call delegate several times in one response to run tasks in parallel.',
      'The worker uses your model, thinking level, and speed unless you set them. It keeps them for every later message. Models:',
      ...models.flatMap((model) => (model.retired === true ? [] : [modelChoice(model)])),
    ].join('\n'),
    inputSchema: DelegateArguments,
  })

const MessageArguments = Schema.Struct({
  worker: Schema.String.annotate({
    description:
      'The worker ID from a delegate or message_worker result, or from a worker that the user mentions.',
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

const decodeDelegate = Schema.decodeUnknownResult(DelegateArguments, {
  onExcessProperty: 'error',
})

const decodeMessage = Schema.decodeUnknownOption(MessageArguments, {
  onExcessProperty: 'error',
})

export const decodeTask = (input: Schema.Json) =>
  Result.flatMap(
    Result.mapError(
      decodeDelegate(input),
      (error) =>
        `Invalid arguments for ${delegateToolName}: ${SchemaIssue.makeFormatterDefault()(error.issue)}`,
    ),
    (decoded) => {
      const task = decoded.task.trim()

      return task === ''
        ? Result.fail('Delegate requires a non-empty task.')
        : Result.succeed({ ...decoded, task })
    },
  )

export const selectionRefusal = (
  {
    field,
    value,
    choices,
  }: {
    readonly field: keyof ThreadSettings
    readonly value: string
    readonly choices: ReadonlyArray<string>
  },
  model: string,
) =>
  field === 'model'
    ? `No model has the ID ${value}. Set model to one of: ${choices.join(', ')}.`
    : `Model ${model} does not accept ${value} ${field}. Set ${field} to one of: ${choices.join(', ')}.`

const projectWorkerSettings = (events: ReadonlyArray<ThreadEvent>, worker: ThreadId) =>
  events.find(
    (event): event is DelegatedTask & { readonly settings: ThreadSettings } =>
      event._tag === 'TaskDelegated' && event.worker === worker && event.settings !== undefined,
  )?.settings

export const decodeWorkerMessage = (input: Schema.Json) =>
  decodeMessage(input).pipe(
    Option.map(({ worker, text }) => ({ worker: ThreadId.make(worker.trim()), text: text.trim() })),
    Option.filter(({ worker, text }) => worker !== '' && text !== ''),
  )

export const taskInputId = (toolCallId: ToolCallId) => InputId.make(`task:${toolCallId}`)

export const messageInputId = (toolCallId: ToolCallId) => InputId.make(`message:${toolCallId}`)

type WorkerInput = {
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

  if (projectOpenTasks(events, runId).some(({ task }) => task.worker === worker)) {
    return Option.some({ _tag: 'WorkerMessaged', runId, toolCallId, worker, text })
  }

  const settings = projectWorkerSettings(events, worker)

  return Option.some({
    _tag: 'TaskDelegated',
    runId,
    toolCallId,
    worker,
    task: text,
    ...(settings && { settings }),
  })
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
      readonly questions: ReadonlyArray<Question>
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

const questionBlock = ({ question, field, options }: Question) => {
  if (field === 'YesNo') {
    return `${question}\n\nAnswer yes or no.`
  }

  if (options.length === 0) {
    return question
  }

  return [
    question,
    [
      field === 'MultipleChoice' ? 'Options (choose any that apply):' : 'Options:',
      ...options.map(({ label, description }) =>
        description === undefined ? `- ${label}` : `- ${label}: ${description}`,
      ),
    ].join('\n'),
  ].join('\n\n')
}

const questionText = (worker: ThreadId, questions: ReadonlyArray<Question>) =>
  [`Worker ${worker} asks:`, ...questions.map(questionBlock)].join('\n\n')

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
    const { questions } = reply

    return Option.some({
      _tag: 'Asked',
      questions,
      outcome: { _tag: 'Completed', content: questionText(worker, questions) },
    })
  }

  return Option.some({
    _tag: 'Stopped',
    outcome: stopOutcome(worker, later.slice(0, later.indexOf(reply)), reply),
  })
}

export const projectCallReply = (
  events: ReadonlyArray<ThreadEvent>,
  call: WorkerCall,
): Option.Option<WorkerReply> => {
  const input = workerInput(call)

  if (
    call._tag === 'WorkerMessaged' &&
    submittedInput(events, input.inputId) === undefined &&
    projectPendingQuestion(events) === undefined
  ) {
    return Option.some({
      _tag: 'Stopped',
      outcome: {
        _tag: 'Failed',
        message: `Worker ${call.worker} is no longer waiting for an answer.`,
      },
    })
  }

  return projectWorkerReply(events, input)
}

export const taskContinuation = (
  events: ReadonlyArray<ThreadEvent>,
): 'Idle' | 'Waiting' | 'Ready' => {
  const { runId } = projectThreadRun(events)

  if (runId === undefined) {
    return 'Idle'
  }

  const since = latestResponseSequence(events, runId)
  const open = projectOpenTasks(events, runId)
  const pending = open.some((task) => task.pending !== undefined)
  const waiting = open.some((task) => task.pending === undefined)

  const ready = events.some(
    (event) =>
      event.sequence > since &&
      (event._tag === 'TaskAsked' ||
        (!pending && event._tag === 'TaskFinished') ||
        (waiting && event._tag === 'QuestionAnswered')) &&
      event.runId === runId,
  )

  return ready ? 'Ready' : pending ? 'Waiting' : 'Idle'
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
      ...withdrawRunInterrupts(events, runId),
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
    ? { _tag: 'TaskAsked', runId, toolCallId, questions: reply.questions }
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

      const reply = projectCallReply(yield* store.read(pending.worker), pending)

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

  return [...history, ...collected.flat()]
})
