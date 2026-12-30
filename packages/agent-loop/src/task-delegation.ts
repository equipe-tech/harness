import { ThreadId } from '@harness/contracts/ids'
import type { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import { laneTitleLimit } from '@harness/contracts/lane-title'
import type { Question } from '@harness/contracts/question'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadSettings } from '@harness/contracts/thread-settings'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { defaultWorkerLimit } from '@harness/contracts/worker-limit'
import { Context, Effect, Layer, Option, Result, Schema, SchemaIssue } from 'effect'

import { speeds, thinkingLevels } from './model-provider.ts'
import type { ModelCapability } from './model-provider.ts'
import type { TaskCheckouts } from './task-checkouts.ts'
import { threadWaitReady } from './thread-coordination.ts'
import { unreadNotices } from './thread-notices.ts'
import { isQueuedInput, pendingInput, submittedInput } from './thread-projections.ts'
import {
  latestResponseSequence,
  projectOpenTasks,
  projectPendingQuestion,
  projectRunTasks,
  projectThreadRun,
  waitsForRun,
} from './thread-status.ts'
import type { DelegatedTask, OpenTask, WorkerCall } from './thread-status.ts'
import { toolDefinition } from './tool-registry.ts'
import type { ToolFailure } from './tool-registry.ts'
import { messageInputId, taskInputId } from './worker-input-id.ts'

export class TaskDelegation extends Context.Service<
  TaskDelegation,
  { readonly taskLimit: Effect.Effect<number, ToolFailure>; readonly checkouts?: TaskCheckouts }
>()('@harness/agent-loop/TaskDelegation') {
  static readonly layer = (
    taskLimit: Effect.Effect<number, ToolFailure> = Effect.succeed(defaultWorkerLimit),
    checkouts?: TaskCheckouts,
  ) => Layer.succeed(TaskDelegation, { taskLimit, ...(checkouts && { checkouts }) })
}

const DelegateArguments = Schema.Struct({
  task: Schema.String.annotate({
    description:
      'What the worker must do. State the goal, the relevant files, and the result to return.',
  }),
  name: Schema.optionalKey(
    Schema.String.annotate({
      description: 'The worker role: worker (default), readonly, or an agent definition name.',
    }),
  ),
  model: Schema.optionalKey(
    Schema.String.annotate({
      description: 'The model ID for the worker. Omit it to use that of the role, else yours.',
    }),
  ),
  thinking: Schema.optionalKey(
    Schema.Literals(thinkingLevels).annotate({
      description:
        'The thinking level for the worker. Omit it to use that of the role, else yours. The model must accept it.',
    }),
  ),
  speed: Schema.optionalKey(
    Schema.Literals(speeds).annotate({
      description:
        'The speed for the worker. Omit it to use that of the role, else yours. The model must accept it.',
    }),
  ),
  lane: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'Two to four words that name this work for the user, or the exact title of its lane on your board.',
    }),
  ),
  isolate: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: 'Give the worker its own Git worktree.',
    }),
  ),
})

export const delegateToolName = 'delegate'

export type DelegateRequest = typeof DelegateArguments.Type

const modelChoice = ({ id, provider, thinkingLevels, speeds }: ModelCapability) =>
  `- ${id} (${provider}). Thinking: ${thinkingLevels.join(', ')}. Speed: ${speeds.join(', ')}.`

export const delegateTool = (models: ReadonlyArray<ModelCapability>) =>
  toolDefinition({
    name: delegateToolName,
    description: [
      'Delegate one task to a worker agent and wait for its reply. The worker starts without this conversation, in the same working directory unless isolate is set. The result names the worker. It holds the final message of the worker, or a question that the worker asks before it continues. Answer a question with message_worker. Call delegate several times in one response to run tasks in parallel. Each reply resumes you when it arrives, and the other calls show as still working. The user limits how many worker calls can be pending at once. A call past the limit gets an error that names it. When you need more workers, make the remaining calls as replies arrive.',
      'name sets the role of the worker for all its tasks. worker, the default, has your work tools. readonly can only read, search, find files, and recall. It has no shell, so put any diff it must judge in the task. Other names are agent definitions, .agents/agents/<name>.md in the working directory or ~/.agents/agents. One adds instructions and can set read-only, model, thinking, and speed.',
      'Set isolate when several workers write files at once. Each gets a Git worktree with a snapshot of your checkout, without ignored files such as installed dependencies. Its reply says how to integrate its changes.',
      'The worker uses your model, thinking level, and speed unless you or its role set them. It keeps them for every later message. Models:',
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
    'Send text to one of your workers and wait for its reply. A worker that asked a question takes the text as the answer. A worker that finished takes it as a new task and keeps its conversation. A worker that is still working takes no message, so call stop_worker first to redirect it. The result has the form of a delegate result. If the answer to a worker question does not follow from the task or from the instructions of the user, call ask first.',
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
    ({ lane: name = '', ...decoded }) => {
      const task = decoded.task.trim()
      const lane = name.trim().slice(0, laneTitleLimit).trim()

      return task === ''
        ? Result.fail('Delegate requires a non-empty task.')
        : Result.succeed({ ...decoded, task, ...(lane && { lane }) })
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

export const unknownWorker = (worker: ThreadId) =>
  `No worker has the ID ${worker}. Use the worker ID from a delegate or message_worker result, or from a worker that the user mentions.`

export const decodeWorkerMessage = (input: Schema.Json) =>
  decodeMessage(input).pipe(
    Option.map(({ worker, text }) => ({ worker: ThreadId.make(worker.trim()), text: text.trim() })),
    Option.filter(({ worker, text }) => worker !== '' && text !== ''),
  )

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
  const first = events.find(
    (event): event is DelegatedTask => event._tag === 'TaskDelegated' && event.worker === worker,
  )

  if (first === undefined) {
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
    ...(first.role && { role: first.role }),
    ...(first.lane && { lane: first.lane }),
    ...(first.isolation && { isolation: {} }),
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
  (event._tag === 'RunPaused' && event.pendingEnd === undefined)

export const lastAssistantText = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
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

const parkedOnWorkers = (events: ReadonlyArray<ThreadEvent>, runId: RunId | undefined) =>
  runId !== undefined &&
  projectPendingQuestion(events, runId) === undefined &&
  projectOpenTasks(events, runId).some((task) => task.pending !== undefined)

export const canReadParkedNotices = (events: ReadonlyArray<ThreadEvent>) =>
  unreadNotices(events).length > 0 && parkedOnWorkers(events, projectThreadRun(events).runId)

export const taskContinuation = (
  events: ReadonlyArray<ThreadEvent>,
): 'Idle' | 'Waiting' | 'Ready' => {
  const { runId } = projectThreadRun(events)

  if (runId === undefined) {
    return 'Idle'
  }

  const since = latestResponseSequence(events, runId)
  const open = projectOpenTasks(events, runId)
  const waiting = waitsForRun(events, runId).length > 0
  const pending = waiting || open.some((task) => task.pending !== undefined)
  const parked = open.some((task) => task.pending !== undefined)
  const steered = pending && pendingInput(events).some(({ delivery }) => delivery === 'Interrupt')

  const ready =
    steered ||
    threadWaitReady(events, runId) ||
    events.some(
      (event) =>
        event.sequence > since &&
        (event._tag === 'TaskAsked' ||
          event._tag === 'TaskFinished' ||
          (parked && event._tag === 'ThreadNoticeRead') ||
          ((waiting || open.length > 0) && event._tag === 'QuestionAnswered')) &&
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
      result.toolCallId === calls.at(-1)?.toolCallId &&
      result.outcome._tag !== 'Cancelled'

    return replied ? [] : calls.map(workerInput)
  })

export const closeTask = (
  runId: RunId,
  { task, pending }: OpenTask,
): ReadonlyArray<ThreadEventData> => [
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
]

export const closeOpenTasks = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
): ReadonlyArray<ThreadEventData> =>
  projectOpenTasks(events, runId).flatMap((task) => closeTask(runId, task))
