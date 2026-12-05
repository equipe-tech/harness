import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { compileSummary } from './history-summary.ts'
import type { FileOperations } from './history-summary.ts'
import type { ModelCapability } from './model-provider.ts'
import { promptCharacters } from './run-response.ts'
import {
  contextMessages,
  entryMessages,
  heldBeforeCut,
  latestCompaction,
  modelContext,
  projectPendingQuestion,
} from './thread-projections.ts'
import type { HistoryEntry, ModelMessage, PendingQuestion } from './thread-projections.ts'
import type { ToolDefinition } from './tool-registry.ts'

export type HistoryCompaction = Extract<ThreadEventData, { _tag: 'HistoryCompacted' }>

type CompactionInput = {
  readonly events: ReadonlyArray<ThreadEvent>
  readonly runId: RunId
  readonly model: Pick<ModelCapability, 'id' | 'contextWindow'>
  readonly systemPrompt: string
  readonly tools: ReadonlyArray<ToolDefinition>
  readonly fileOperations: FileOperations
  readonly reason: HistoryCompaction['reason']
}

const triggerFraction = 0.8
const retainedFraction = 0.5
const summaryFraction = 0.02
const assumedCharactersPerToken = 4
const assumedFraction = 0.05
const summaryBudget = { minimum: 1000, maximum: 32_000 }

const characters = (messages: ReadonlyArray<ModelMessage>) => JSON.stringify(messages).length

const measuredMessages = (
  events: ReadonlyArray<ThreadEvent>,
  measured: Extract<ThreadEvent, { _tag: 'ResponseEnded' }>,
) => {
  const context = modelContext(events.filter(({ sequence }) => sequence <= measured.sequence))
  const entries = [...context.held, ...context.tail]

  const index = entries.findIndex(
    (entry) => entry._tag === 'Response' && entry.response.responseId === measured.responseId,
  )

  const answered = entries[index]

  const sent =
    answered?._tag === 'Response'
      ? [...entries.slice(0, index).flatMap(entryMessages), answered.response]
      : entries.flatMap(entryMessages)

  return contextMessages({ summary: context.summary, held: [], tail: [] }).concat(sent)
}

export const estimateContext = (
  {
    events,
    model,
    systemPrompt,
    tools,
  }: Pick<CompactionInput, 'events' | 'model' | 'systemPrompt' | 'tools'>,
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

  const prompt = promptCharacters({ systemPrompt, tools })
  const request = prompt + characters(contextMessages(context))

  if (!measured) {
    return {
      tokens: Math.ceil(request / assumedCharactersPerToken),
      charactersPerToken: assumedCharactersPerToken,
    }
  }

  const { input, output, cacheRead, cacheWrite } = measured.usage
  const used = input + output + cacheRead + cacheWrite
  const sent = measured.promptCharacters + characters(measuredMessages(events, measured))
  const assumed = model.contextWindow * assumedFraction
  const charactersPerToken = (sent + assumed * assumedCharactersPerToken) / (used + assumed)

  return {
    tokens: Math.max(0, used + Math.ceil((request - sent) / charactersPerToken)),
    charactersPerToken,
  }
}

const lastKeptResponse = (
  tail: ReadonlyArray<HistoryEntry>,
  pending: PendingQuestion | undefined,
) => {
  const question =
    pending === undefined
      ? -1
      : tail.findIndex(
          (entry) =>
            entry._tag === 'Response' &&
            entry.runId === pending.runId &&
            entry.response.items.some(
              (item) => item._tag === 'ToolCall' && item.toolCallId === pending.toolCallId,
            ),
        )

  return question >= 0 ? question : tail.findLastIndex(({ _tag }) => _tag === 'Response')
}

const cutCandidates = (
  tail: ReadonlyArray<HistoryEntry>,
  size: (entry: HistoryEntry) => number,
  retained: number,
  releasesHeld: boolean,
  pending: PendingQuestion | undefined,
): ReadonlyArray<HistoryEntry> => {
  const lastResponse = lastKeptResponse(tail, pending)
  const latest = tail[lastResponse]

  if (!latest || (lastResponse === 0 && !releasesHeld)) {
    return []
  }

  let cut = lastResponse
  let kept = tail.slice(lastResponse).reduce((sum, entry) => sum + size(entry), 0)

  for (let index = lastResponse - 1; index >= 1; index -= 1) {
    const entry = tail[index]

    kept += entry ? size(entry) : 0

    if (kept > retained) {
      break
    }

    cut = index
  }

  const earliest = tail[cut]

  return earliest && earliest !== latest ? [earliest, latest] : [latest]
}

export const planCompaction = (
  input: CompactionInput,
  context = modelContext(input.events),
): Option.Option<HistoryCompaction> => {
  const { events, runId, model, reason, fileOperations } = input
  const { tokens, charactersPerToken } = estimateContext(input, context)
  const window = model.contextWindow

  if (reason === 'Trigger' && tokens < window * triggerFraction) {
    return Option.none()
  }

  const held = heldBeforeCut(events, runId)

  const entryTokens = (entry: HistoryEntry) =>
    Math.ceil(characters(entryMessages(entry)) / charactersPerToken)

  const heldTokens = [...context.held, ...context.tail]
    .filter(held)
    .reduce((sum, entry) => sum + entryTokens(entry), 0)

  const retained = retainedFraction * (reason === 'Overflow' ? Math.min(window, tokens) : window)

  const previous = latestCompaction(events)
  const before = characters(contextMessages(context))

  const windowBudget = Math.min(
    summaryBudget.maximum,
    Math.max(summaryBudget.minimum, Math.floor(window * charactersPerToken * summaryFraction)),
  )

  const compact = ({ sequence: firstKept }: HistoryEntry): Option.Option<HistoryCompaction> => {
    const removed =
      before -
      characters(
        contextMessages(modelContext(events, Option.some({ firstKept, runId, summary: '' }))),
      )

    const budget = Math.min(windowBudget, removed - 1)

    if (budget <= 0) {
      return Option.none()
    }

    const compiled = compileSummary({
      events,
      from: Option.match(previous, { onNone: () => 1, onSome: (event) => event.firstKept }),
      until: firstKept,
      fileOperations,
      stored: Option.getOrElse(previous, () => ({ excerpts: [], dropped: 0 })),
      budget,
    })

    const compaction: HistoryCompaction = {
      _tag: 'HistoryCompacted',
      runId,
      reason,
      firstKept,
      ...compiled,
    }

    return characters(contextMessages(modelContext(events, Option.some(compaction)))) < before
      ? Option.some(compaction)
      : Option.none()
  }

  return Option.firstSomeOf(
    cutCandidates(
      context.tail,
      (entry) => (held(entry) ? 0 : entryTokens(entry)),
      retained - heldTokens,
      context.held.some((entry) => !held(entry)),
      projectPendingQuestion(events),
    )
      .values()
      .map(compact),
  )
}
