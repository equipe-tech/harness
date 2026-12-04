import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { compileSummary } from './history-summary.ts'
import type { ModelCapability } from './model-provider.ts'
import {
  contextMessages,
  entryMessages,
  latestCompaction,
  modelContext,
} from './thread-projections.ts'
import type { HistoryEntry, ModelContext, ModelMessage } from './thread-projections.ts'
import type { ToolDefinition } from './tool-registry.ts'

export type HistoryCompaction = Extract<ThreadEventData, { _tag: 'HistoryCompacted' }>

type CompactionInput = {
  readonly events: ReadonlyArray<ThreadEvent>
  readonly runId: RunId
  readonly model: Pick<ModelCapability, 'id' | 'contextWindow'>
  readonly systemPrompt: string
  readonly tools: ReadonlyArray<ToolDefinition>
  readonly reason: HistoryCompaction['reason']
}

const triggerFraction = 0.8
const retainedFraction = 0.5
const summaryFraction = 0.02
const charactersPerToken = 4
const summaryBudget = { minimum: 1000, maximum: 32_000 }

const characters = (messages: ReadonlyArray<ModelMessage>) => JSON.stringify(messages).length

const tokens = (size: number) => Math.ceil(size / charactersPerToken)

const entryTokens = (entry: HistoryEntry) => tokens(characters(entryMessages(entry)))

const laterMessages = (
  { running, tail }: ModelContext,
  response: Extract<ThreadEvent, { _tag: 'ResponseEnded' }>,
) => {
  const entries = [...running, ...tail]

  const index = entries.findIndex(
    (entry) => entry._tag === 'Response' && entry.response.responseId === response.responseId,
  )

  const answered = entries[index]

  if (answered?._tag !== 'Response') {
    return entries.filter(({ sequence }) => sequence > response.sequence).flatMap(entryMessages)
  }

  return [...answered.results, ...entries.slice(index + 1).flatMap(entryMessages)]
}

export const estimateContext = (
  { events, model, systemPrompt, tools }: Omit<CompactionInput, 'runId' | 'reason'>,
  context = modelContext(events),
) => {
  const compacted = Option.match(latestCompaction(events), {
    onNone: () => 0,
    onSome: ({ sequence }) => sequence,
  })

  const measured = events.findLast(
    (event): event is Extract<ThreadEvent, { _tag: 'ResponseEnded' }> =>
      event._tag === 'ResponseEnded' &&
      event.model === model.id &&
      event.sequence > compacted &&
      event.usage.input + event.usage.cacheRead + event.usage.cacheWrite > 0,
  )

  if (!measured) {
    return tokens(
      systemPrompt.length + JSON.stringify(tools).length + characters(contextMessages(context)),
    )
  }

  const { input, output, cacheRead, cacheWrite } = measured.usage

  return (
    input + output + cacheRead + cacheWrite + tokens(characters(laterMessages(context, measured)))
  )
}

const firstKeptEntry = (tail: ReadonlyArray<HistoryEntry>, retained: number) => {
  const lastResponse = tail.findLastIndex(({ _tag }) => _tag === 'Response')

  if (lastResponse < 1) {
    return Option.none<HistoryEntry>()
  }

  let cut = lastResponse
  let kept = tail.slice(lastResponse).reduce((sum, entry) => sum + entryTokens(entry), 0)

  for (let index = lastResponse - 1; index >= 1; index -= 1) {
    const entry = tail[index]

    kept += entry ? entryTokens(entry) : 0

    if (kept > retained) {
      break
    }

    cut = index
  }

  return Option.fromUndefinedOr(tail[cut])
}

export const planCompaction = (input: CompactionInput): Option.Option<HistoryCompaction> => {
  const { events, runId, model, reason } = input
  const context = modelContext(events)
  const estimate = estimateContext(input, context)
  const window = model.contextWindow

  if (reason === 'Trigger' && estimate < window * triggerFraction) {
    return Option.none()
  }

  const retained = retainedFraction * (reason === 'Overflow' ? Math.min(window, estimate) : window)

  return firstKeptEntry(context.tail, retained).pipe(
    Option.map(({ sequence: firstKept }): HistoryCompaction => {
      const previous = latestCompaction(events)

      const compiled = compileSummary({
        events,
        from: Option.match(previous, { onNone: () => 1, onSome: (event) => event.firstKept }),
        until: firstKept,
        stored: Option.getOrElse(previous, () => ({ excerpts: [], dropped: 0 })),
        budget: Math.min(
          summaryBudget.maximum,
          Math.max(
            summaryBudget.minimum,
            Math.floor(window * charactersPerToken * summaryFraction),
          ),
        ),
      })

      return { _tag: 'HistoryCompacted', runId, reason, firstKept, ...compiled }
    }),
    Option.filter(
      (compaction) =>
        characters(contextMessages(modelContext(events, Option.some(compaction)))) <
        characters(contextMessages(context)),
    ),
  )
}
