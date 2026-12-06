import { projectAttachmentWithholdings } from '@harness/agent-loop/thread-projections'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { attachmentWithholdingNotice } from '@harness/contracts/input-attachment'
import type { NestedToolCall, ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome, TurnItem } from '@harness/contracts/turn-item'
import type { RunOutput } from '@harness/thread-runtime/run-observation'
import { Effect, Match } from 'effect'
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
      ItemCompleted: ({ item }) => itemLine(item),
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
        `Task delegated to worker ${worker.slice(0, 8)}: ${preview(task)}`,
      TaskFinished: () => undefined,
      ProviderAccountBound: () => undefined,
      ProviderAccountChanged: () => 'Provider account changed.',
      HistoryCompacted: () => 'History compacted.',
      AttachmentsWithheld: () => undefined,
      RunPaused: () => undefined,
      RunCancelled: () => 'Run cancelled.',
      RunEnded: () => undefined,
    }),
  )

type TimelineWriter = {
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
): ((entry: RunOutput) => void) => {
  const describe = eventLine(now)
  let streamed: { readonly responseId: ResponseId; readonly text: string } | undefined
  let cancelledRun: RunId | undefined

  let answer:
    | Pick<Extract<ThreadEvent, { _tag: 'QuestionAnswered' }>, 'runId' | 'toolCallId'>
    | undefined

  const renderDelta = ({ responseId, runId, text }: Extract<RunOutput, { _tag: 'TextDelta' }>) => {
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

  return (entry) => {
    if (entry._tag === 'TextDelta') {
      return renderDelta(entry)
    }

    const { event } = entry

    switch (event._tag) {
      case 'ItemCompleted':
        if (event.item._tag === 'AssistantText') {
          return renderCommittedText(event.responseId, event.item.text)
        }

        break
      case 'ResponseEnded':
        if (streamed?.responseId === event.responseId) {
          streamed = undefined
        }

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

export const makeThreadTimeline = (
  writer: TimelineWriter,
  now: () => number,
  {
    id,
    store,
    streamDeltas,
  }: TimelineOptions & {
    readonly id: ThreadId
    readonly store: Pick<ThreadStore['Service'], 'read'>
  },
) => {
  const renderEntry = makeTimeline(writer, now, { streamDeltas })
  let endSequence: number | undefined

  const render = Effect.fnUntraced(function* (entry: RunOutput) {
    if (entry.threadId !== id) {
      return
    }

    if (entry._tag === 'EventAppended') {
      const { event } = entry

      if (event._tag === 'AttachmentsWithheld') {
        const names = yield* store.read(id).pipe(
          Effect.map((history) => projectAttachmentWithholdings(history).get(event.sequence)),
          Effect.orElseSucceed(() => undefined),
        )

        return writer.line(terminalInline(attachmentWithholdingNotice(names ?? [])))
      }

      if (event._tag === 'RunEnded' || event._tag === 'RunCancelled') {
        endSequence = event.sequence
      }
    }

    renderEntry(entry)
  })

  return {
    render,
    get endSequence() {
      return endSequence
    },
  }
}
