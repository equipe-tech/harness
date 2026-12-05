import type { ResponseId, RunId } from '@harness/contracts/ids'
import type { NestedToolCall, ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome, TurnItem } from '@harness/contracts/turn-item'
import { Match } from 'effect'
import type { Schema } from 'effect'

import type { RunOutput } from './harness-runtime.ts'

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
      ProviderAccountBound: () => undefined,
      ProviderAccountChanged: () => 'Provider account changed.',
      HistoryCompacted: () => 'History compacted.',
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

  let streamed:
    | { readonly responseId: ResponseId; readonly items: Map<number | undefined, string> }
    | undefined

  let cancelledRun: RunId | undefined

  const renderDelta = ({
    responseId,
    runId,
    itemIndex,
    text,
  }: Extract<RunOutput, { _tag: 'TextDelta' }>) => {
    if (!streamDeltas || !text || runId === cancelledRun) {
      return
    }

    if (streamed?.responseId !== responseId) {
      streamed = { responseId, items: new Map() }
    }

    const { items } = streamed

    items.set(itemIndex, (items.get(itemIndex) ?? '') + text)

    writer.text(text)
  }

  const renderCommittedText = (responseId: ResponseId, text: string, itemIndex?: number) => {
    const items = streamed?.responseId === responseId ? streamed.items : undefined
    const draft = items?.get(itemIndex)
    const matched = draft !== undefined && draft.startsWith(text)

    if (itemIndex !== undefined) {
      items?.delete(itemIndex)
    } else if (matched) {
      items?.set(undefined, draft.slice(text.length))
    }

    if (!matched) {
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

    if (streamed.items.values().some(Boolean)) {
      const suffix = retrying ? ' The retry writes a new response.' : ''

      writer.line(`Discarded the uncommitted text above.${suffix}`)
    }

    streamed = undefined
  }

  return (entry) => {
    if (entry._tag === 'TextDelta') {
      return renderDelta(entry)
    }

    const { event } = entry

    switch (event._tag) {
      case 'ItemCompleted':
        if (event.item._tag === 'AssistantText') {
          return renderCommittedText(event.responseId, event.item.text, event.itemIndex)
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

    const line = describe(event)

    if (line) {
      writer.line(line)
    }
  }
}
