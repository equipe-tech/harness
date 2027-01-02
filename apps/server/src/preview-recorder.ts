import type { BackgroundCommand } from '@harness/contracts/background-command'
import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ImageAttachment, InputAttachment } from '@harness/contracts/input-attachment'
import type { Mention } from '@harness/contracts/mention'
import { legacyQuestion, replyText } from '@harness/contracts/question'
import type { Question, QuestionReply } from '@harness/contracts/question'
import type { SideChat } from '@harness/contracts/side-chat'
import { ThreadSequence } from '@harness/contracts/thread-event'
import type { RunFailure, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import type { PendingQuestion, ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Schema } from 'effect'

import { backgroundClosure } from './completion-batch.ts'

const completed: ToolOutcome = { _tag: 'Completed', content: '' }

export const withPreviewUsage = (
  events: ReadonlyArray<ThreadEvent>,
  sample = {
    usage: { input: 5600, output: 3240, cacheRead: 77_400, cacheWrite: 1200 },
    timing: { timeToFirstTokenMs: 480, generationMs: 39_500 },
  },
) => {
  const first = events.find((event) => event._tag === 'ResponseEnded')

  return events.map((event) => (event === first ? { ...first, ...sample } : event))
}

export const exited = (code: number): ToolOutcome => ({
  _tag: 'Completed',
  content: { exit_code: code, output: '' },
})

export const record = (name: string, startedAt: number) => {
  let runId = RunId.make(`${name}-run`)
  let responseId = ResponseId.make(`${name}-response`)
  const cellId = CellId.make(`${name}-cell`)
  const events: Array<ThreadEvent> = []
  const open: Array<ToolCallId> = []
  const tasks = new Map<string, ToolCallId>()
  let at = startedAt
  let asked: PendingQuestion | undefined

  const add = (event: ThreadEventData) => {
    events.push({ ...event, sequence: ThreadSequence.make(events.length + 1), recordedAt: at })
  }

  const endResponse = () => {
    add({
      _tag: 'ResponseEnded',
      runId,
      responseId,
      model: 'preview',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 0,
    })

    responseId = ResponseId.make(`${name}-response-${events.length}`)
  }

  const nextCall = () => {
    const toolCallId = ToolCallId.make(`${name}-call-${events.length}`)

    open.push(toolCallId)

    return toolCallId
  }

  const lastCall = () => open.pop() ?? ToolCallId.make(`${name}-call`)

  const startCall = (tool: string, args: Schema.Json) => {
    const toolCallId = nextCall()

    add({
      _tag: 'ItemCompleted',
      runId,
      responseId,
      item: { _tag: 'ToolCall', toolCallId, name: tool, arguments: args },
    })

    add({ _tag: 'ToolCallStarted', runId, toolCallId })

    return toolCallId
  }

  const recorder = {
    get runId() {
      return runId
    },
    events,
    after: (seconds: number) => {
      at += seconds * 1000

      return recorder
    },
    input: (
      text: string,
      attachments: ReadonlyArray<InputAttachment> = [],
      mentions: ReadonlyArray<Mention> = [],
    ) => {
      const inputId = InputId.make(`${name}-input-${events.length}`)

      if (events.at(-1)?._tag === 'RunEnded') {
        runId = RunId.make(`${name}-run-${events.length}`)
      }

      add({ _tag: 'InputQueued', inputId, text, delivery: 'Interrupt', attachments, mentions })

      add({ _tag: 'InputAccepted', inputId, runId })

      return recorder
    },
    backgroundExit: (command: BackgroundCommand) => {
      const closed = backgroundClosure(command, runId)

      if (closed) {
        add(closed)
      }

      return recorder
    },
    backgroundResume: () => {
      const inputId = InputId.make(`${name}-input-${events.length}`)

      runId = RunId.make(`${name}-run-${events.length}`)

      add({
        _tag: 'InputQueued',
        inputId,
        text: '',
        delivery: 'FollowUp',
        attachments: [],
        mentions: [],
        continuation: true,
        background: [],
      })

      add({ _tag: 'InputAccepted', inputId, runId })

      return recorder
    },
    thought: (text: string) => {
      add({ _tag: 'ItemCompleted', runId, responseId, item: { _tag: 'Reasoning', text } })

      return recorder
    },
    say: (text: string) => {
      add({ _tag: 'ItemCompleted', runId, responseId, item: { _tag: 'AssistantText', text } })

      return recorder
    },
    call: (tool: string, args: Schema.Json) => {
      startCall(tool, args)

      return recorder
    },
    cell: () => {
      add({ _tag: 'CellStarted', runId, cellId, toolCallId: startCall('exec', '') })

      return recorder
    },
    endCell: () => {
      add({ _tag: 'CellEnded', runId, cellId, status: 'Completed' })

      return recorder
    },
    nested: (tool: string, args: Schema.Json, outcome: ToolOutcome = completed) => {
      const toolCallId = ToolCallId.make(`${name}-nested-${events.length}`)
      const line = events.length

      add({
        _tag: 'ToolCallStarted',
        runId,
        toolCallId,
        nested: { cellId, line, name: tool, arguments: args },
      })

      at += 1000

      add({ _tag: 'ToolCallFinished', runId, toolCallId, outcome, nested: { cellId, line } })

      return recorder
    },
    show: (images: ReadonlyArray<ImageAttachment>) => {
      add({
        _tag: 'ToolCallFinished',
        runId,
        toolCallId: lastCall(),
        outcome: completed,
        cellDelivery: { cellId, status: 'Collected', images },
      })

      return recorder
    },
    finish: (outcome: ToolOutcome = completed) => {
      endResponse()

      add({ _tag: 'ToolCallFinished', runId, toolCallId: lastCall(), outcome })

      return recorder
    },
    ask: (questions: ReadonlyArray<Question>) => {
      const toolCallId = nextCall()

      asked = { runId, toolCallId, questions }

      endResponse()

      add({ _tag: 'QuestionAsked', runId, toolCallId, questions })

      return recorder
    },
    answer: (reply: QuestionReply) => {
      const toolCallId = lastCall()
      const text = replyText(asked?.questions ?? [], reply)
      const inputId = InputId.make(`${name}-answer-${events.length}`)

      add({ _tag: 'QuestionAnswered', runId, toolCallId, inputId, text, reply })

      add({
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: { _tag: 'Completed', content: text },
      })

      asked = undefined

      return recorder
    },
    waiting: (): Partial<ThreadDetail> =>
      asked === undefined ? { runId } : { runId, pendingQuestion: asked },
    delegate: (
      task: string,
      worker: string,
      profile: Pick<Extract<ThreadEventData, { _tag: 'TaskDelegated' }>, 'role' | 'settings'> = {},
    ) => {
      const toolCallId = nextCall()

      tasks.set(worker, toolCallId)

      add({
        _tag: 'TaskDelegated',
        runId,
        toolCallId,
        worker: ThreadId.make(worker),
        task,
        ...profile,
      })

      return recorder
    },
    reply: (worker: string, question?: string) => {
      const toolCallId = tasks.get(worker)

      if (toolCallId !== undefined) {
        add(
          question === undefined
            ? { _tag: 'TaskFinished', runId, toolCallId }
            : { _tag: 'TaskAsked', runId, toolCallId, questions: [legacyQuestion(question, [])] },
        )

        add({ _tag: 'ToolCallFinished', runId, toolCallId, outcome: completed })
      }

      return recorder
    },
    retry: (attempt: number, wait = 8000) => {
      add({
        _tag: 'ResponseRetryScheduled',
        runId,
        responseId,
        reason: 'RateLimited',
        attempt,
        retryAt: at + wait,
      })

      return recorder
    },
    withhold: () => {
      add({ _tag: 'AttachmentsWithheld', runId, through: ThreadSequence.make(events.length) })

      return recorder
    },
    compact: () => {
      add({
        _tag: 'HistoryCompacted',
        runId,
        reason: 'Trigger',
        firstKept: ThreadSequence.make(1),
        summary: '',
        excerpts: [],
        dropped: 0,
      })

      return recorder
    },
    instructions: (path: string) => {
      add({ _tag: 'InstructionsLoaded', runId, files: [{ path, text: 'Rules.', changed: false }] })

      return recorder
    },
    pause: (failure: RunFailure) => {
      add({ _tag: 'RunPaused', runId, ...failure })

      return recorder
    },
    cancel: () => {
      add({ _tag: 'RunCancelled', runId })

      return recorder
    },
    end: (failure?: RunFailure) => {
      if (!failure) {
        endResponse()
      }

      add(failure ? { _tag: 'RunEnded', runId, failure } : { _tag: 'RunEnded', runId })

      return recorder
    },
  }

  return recorder
}

export type PreviewCase = Pick<ThreadSummary, 'title' | 'status'> & {
  readonly id: string
  readonly events: ReadonlyArray<ThreadEvent>
  readonly detail?: Partial<ThreadDetail>
  readonly coordinator?: string
  readonly sideChat?: SideChat
  readonly project?: string
}
