import { roomPostLine } from '@harness/agent-loop/event-text'
import type { ResponseId, RunId } from '@harness/contracts/ids'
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
      BoardReportDelivered: () => undefined,
      ThreadRequested: () => undefined,
      ThreadNoticeQueued: () => undefined,
      ThreadNoticeRead: ({ source, text }) =>
        `Notice from thread ${source.slice(0, 8)}: ${preview(text)}`,
      RoomPostsRead: ({ posts }) =>
        posts.map((post) => terminalInline(`Room post ${roomPostLine(post)}`)),
      ThreadRequestProgress: () => undefined,
      ThreadNotificationSkipped: () => undefined,
      ThreadRequestClosed: () => undefined,
      ParentObserved: () => undefined,
      ItemCompleted: ({ item }) => itemLine(item),
      ResponseEnded: () => undefined,
      ResponseRetryScheduled: ({ reason, attempt, retryAt }) =>
        `Model request failed (${reason}). Retry ${attempt} in ${Math.max(0, Math.ceil((retryAt - now()) / 1000))}s.`,
      CellStarted: ({ cellId }) => `Cell ${cellId.slice(0, 8)} started.`,
      CellOutputLost: ({ cellId, status }) =>
        `Cell ${cellId.slice(0, 8)} ${status}. Uncollected output lost on restart.`,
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
      InheritedHistoryCompacted: () => undefined,
      AttachmentsWithheld: () => undefined,
      InstructionsLoaded: ({ files }) =>
        `Loaded instructions: ${files.map(({ path }) => terminalInline(path)).join(', ')}.`,
      RunPaused: () => undefined,
      RunCancelled: ({ afterEnd }) => (afterEnd ? 'You stopped this thread.' : 'Run cancelled.'),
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

export const makeTimeline = (
  writer: TimelineWriter,
  now: () => number,
  { streamDeltas }: TimelineOptions,
): ((entry: ThreadOutput) => void) => {
  const describe = eventLine(now)
  let streamed: { readonly responseId: ResponseId; readonly text: string } | undefined
  let cancelledRun: RunId | undefined

  let answer:
    | Pick<Extract<ThreadEvent, { _tag: 'QuestionAnswered' }>, 'runId' | 'toolCallId'>
    | undefined

  const renderDelta = ({
    responseId,
    runId,
    text,
  }: Extract<ThreadOutput, { _tag: 'TextDelta' }>) => {
    if (!streamDeltas || !text || runId === cancelledRun) {
      return
    }

    const previous = streamed?.responseId === responseId ? streamed.text : ''

    streamed = { responseId, text: previous + text }

    writer.text(text)
  }

  const renderCommittedText = (responseId: ResponseId, text: string) => {
    if (streamed?.responseId === responseId && streamed.text.startsWith(text)) {
      streamed = { ...streamed, text: streamed.text.slice(text.length) }
    } else {
      writer.text(text)
    }
  }

  const discardStreamed = (
    event: Extract<ThreadEvent, { _tag: 'ResponseRetryScheduled' | 'RunCancelled' }>,
  ) => {
    const retrying = event._tag === 'ResponseRetryScheduled'

    if (!streamed || (retrying && streamed.responseId !== event.responseId)) {
      return
    }

    if (streamed.text) {
      const suffix = retrying ? ' The retry writes a new response.' : ''

      writer.line(`Discarded the uncommitted text above.${suffix}`)
    }

    streamed = undefined
  }

  const endResponse = (responseId: ResponseId) => {
    if (streamed?.responseId === responseId) {
      streamed = undefined
    }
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

    if (typeof line === 'string') {
      writer.line(line)
    } else {
      line?.forEach(writer.line)
    }
  }

  return (entry) => {
    if (entry._tag === 'TextDelta') {
      return renderDelta(entry)
    }

    const { event } = entry

    switch (event._tag) {
      case 'BoardReportDelivered':
        return writer.text(streamDeltas ? `\n${event.text}\n` : event.text)
      case 'ItemCompleted':
        if (event.item._tag === 'AssistantText') {
          return renderCommittedText(event.responseId, event.item.text)
        }

        break
      case 'ResponseEnded':
        endResponse(event.responseId)

        break
      case 'RunCancelled':
        cancelledRun = event.runId

        discardStreamed(event)

        break
      case 'ResponseRetryScheduled':
        discardStreamed(event)

        break
      default:
        break
    }

    renderEventLine(event)
  }
}
