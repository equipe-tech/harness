import type { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type { NestedToolCall, ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome, TurnItem } from '@harness/contracts/turn-item'
import type { ThreadOutput } from '@harness/contracts/workspace-rpc'
import { Match } from 'effect'
import type { Schema } from 'effect'

import { terminalInline } from './terminal-inline.ts'

const preview = (value: Schema.Json) => {
  const text = (typeof value === 'string' ? value : JSON.stringify(value))
    .replaceAll(/[\s\p{Cc}]+/gu, ' ')
    .trim()

  return text.length > 160 ? `${text.slice(0, 157)}...` : text
}

const call = (id: string, name: string, args: Schema.Json) =>
  `Call ${preview(name)} (${id.slice(0, 12)}): ${preview(args)}`

const nestedPrefix = ({ cellId, line }: Pick<NestedToolCall, 'cellId' | 'line'>) =>
  `  Cell ${cellId.slice(0, 8)}, line ${line}: `

const completedPreview = (content: Schema.Json) => {
  if (
    content &&
    typeof content === 'object' &&
    'output' in content &&
    typeof content.output === 'string'
  ) {
    const exit =
      'exit_code' in content && typeof content.exit_code === 'number'
        ? `exit ${content.exit_code}: `
        : ''

    return preview(`${exit}${content.output.trimStart()}`)
  }

  return preview(content)
}

const outcomePreview = Match.type<ToolOutcome>().pipe(
  Match.tagsExhaustive({
    Completed: ({ content }) => completedPreview(content),
    Failed: ({ message }) => preview(message),
    Cancelled: () => '',
    NotRunAfterRestart: () => '',
    InterruptedByRestart: () => '',
  }),
)

const itemLine = Match.type<TurnItem>().pipe(
  Match.tagsExhaustive({
    ToolCall: ({ toolCallId, name, arguments: args }) => call(toolCallId, name, args),
    AssistantText: () => undefined,
    UserMessage: () => undefined,
    Reasoning: () => undefined,
    ToolResult: () => undefined,
  }),
)

const eventLine = (now: () => number) =>
  Match.type<ThreadEvent>().pipe(
    Match.tagsExhaustive({
      InputQueued: () => undefined,
      InputAccepted: () => 'Input accepted.',
      InputWithdrawn: () => 'Input withdrawn.',
      ItemCompleted: ({ item }) => itemLine(item),
      ResponseStarted: () => undefined,
      ResponseFailed: () => undefined,
      ResponseInterrupted: () => undefined,
      ResponseEnded: () => undefined,
      ResponseRetryScheduled: ({ reason, attempt, retryAt }) =>
        `Model request failed (${reason}). Retry ${attempt} in ${Math.max(0, Math.ceil((retryAt - now()) / 1000))}s.`,
      CellStarted: ({ cellId }) => `Cell ${cellId.slice(0, 8)} started.`,
      CellEnded: ({ cellId, status }) => `Cell ${cellId.slice(0, 8)} ${status}.`,
      ToolCallStarted: ({ toolCallId, nested }) =>
        nested && `${nestedPrefix(nested)}${call(toolCallId, nested.name, nested.arguments)}`,
      ToolCallFinished: ({ toolCallId, outcome, nested }) => {
        const text = outcomePreview(outcome)

        return `${nested ? nestedPrefix(nested) : ''}Result (${toolCallId.slice(0, 12)}) ${outcome._tag}${text ? `: ${text}` : ''}`
      },
      CommandSessionOpened: () => undefined,
      CommandSessionClosed: ({ sessionId, reason }) =>
        reason === 'Lost' ? `Command session ${sessionId} closed.` : undefined,
      QuestionAsked: () => undefined,
      QuestionAnswered: () => 'Answer accepted.',
      TaskDelegated: ({ worker, task }) =>
        `Task sent to worker ${worker.slice(0, 8)}: ${preview(task)}`,
      WorkerMessaged: ({ worker, text }) =>
        `Message sent to worker ${worker.slice(0, 8)}: ${preview(text)}`,
      TaskAsked: () => undefined,
      TaskFinished: () => undefined,
      ProviderAccountBound: () => undefined,
      ProviderAccountChanged: () => 'Provider account changed.',
      HistoryCompacted: () => 'History compacted.',
      AttachmentsWithheld: () => undefined,
      InstructionsLoaded: ({ files }) =>
        `Loaded instructions: ${files.map(({ path }) => terminalInline(path)).join(', ')}.`,
      RunPaused: () => undefined,
      RunCancelled: () => 'Run cancelled.',
      RunEnded: () => undefined,
    }),
  )

export type TimelineWriter = {
  readonly text: (text: string) => void
  readonly line: (line: string) => void
}

type TimelineOptions = {
  readonly streamDeltas: boolean
}

type TextDelta = Extract<ThreadOutput, { _tag: 'TextDelta' }>

export const makeTimeline = (
  writer: TimelineWriter,
  now: () => number,
  { streamDeltas }: TimelineOptions,
): ((entry: ThreadOutput) => void) => {
  const describe = eventLine(now)
  const discardedResponses = new Set<ResponseId>()
  const queuedSteers = new Map<InputId, RunId>()
  let streamed: TextDelta | undefined
  let cancelledRun: RunId | undefined

  let answer:
    | Pick<Extract<ThreadEvent, { _tag: 'QuestionAnswered' }>, 'runId' | 'toolCallId'>
    | undefined

  const renderDelta = (delta: TextDelta) => {
    const { responseId, runId, text } = delta

    if (!streamDeltas || !text || runId === cancelledRun || discardedResponses.has(responseId)) {
      return
    }

    if (queuedSteers.size > 0 && queuedSteers.values().some((target) => target === runId)) {
      discardedResponses.add(responseId)

      return
    }

    const previous = streamed?.responseId === responseId ? streamed.text : ''

    streamed = { ...delta, text: previous + text }

    writer.text(text)
  }

  const renderCommittedText = (responseId: ResponseId, text: string) => {
    if (streamed?.responseId === responseId && streamed.text.startsWith(text)) {
      streamed = { ...streamed, text: streamed.text.slice(text.length) }
    } else {
      writer.text(text)
    }
  }

  const discardStreamed = (runId: RunId, retriedResponse?: ResponseId) => {
    if (
      !streamed ||
      streamed.runId !== runId ||
      (retriedResponse !== undefined && streamed.responseId !== retriedResponse)
    ) {
      return
    }

    discardedResponses.add(streamed.responseId)

    if (streamed.text) {
      const suffix = retriedResponse === undefined ? '' : ' The retry writes a new response.'

      writer.line(`Discarded the uncommitted text above.${suffix}`)
    }

    streamed = undefined
  }

  const renderEventLine = (event: ThreadEvent) => {
    if (event._tag === 'QuestionAnswered') {
      const { runId, toolCallId } = event

      answer = { runId, toolCallId }
    }

    if (
      event._tag === 'ToolCallFinished' &&
      !event.nested &&
      answer?.runId === event.runId &&
      answer.toolCallId === event.toolCallId
    ) {
      answer = undefined

      return
    }

    const line = describe(event)

    if (line) {
      writer.line(line)
    }
  }

  const updateResponse = Match.type<ThreadEvent>().pipe(
    Match.tags({
      InputQueued: ({ delivery, inputId, steerRunId }) => {
        if (delivery === 'Interrupt' && steerRunId !== undefined) {
          queuedSteers.set(inputId, steerRunId)

          discardStreamed(steerRunId)
        }
      },
      InputAccepted: ({ inputId, runId }) => {
        queuedSteers.delete(inputId)

        discardStreamed(runId)
      },
      InputWithdrawn: ({ inputId }) => queuedSteers.delete(inputId),
      ResponseFailed: ({ runId, responseId }) => discardStreamed(runId, responseId),
      ResponseInterrupted: ({ runId, responseId }) => discardStreamed(runId, responseId),
      ResponseEnded: ({ responseId }) => {
        if (streamed?.responseId === responseId) {
          streamed = undefined
        }
      },
      RunCancelled: ({ runId }) => {
        cancelledRun = runId

        discardStreamed(runId)
      },
      ResponseRetryScheduled: ({ runId, responseId }) => discardStreamed(runId, responseId),
    }),
    Match.orElse(() => undefined),
  )

  return (entry) => {
    if (entry._tag === 'TextDelta') {
      return renderDelta(entry)
    }

    const { event } = entry

    if (event._tag === 'ItemCompleted' && event.item._tag === 'AssistantText') {
      return renderCommittedText(event.responseId, event.item.text)
    }

    updateResponse(event)

    renderEventLine(event)
  }
}
