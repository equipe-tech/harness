import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { compileSummary } from './history-summary.ts'
import type { FileOperations } from './history-summary.ts'
import type { ModelCapability } from './model-provider.ts'
import { projectRequestInput, withheldThrough } from './request-attachments.ts'
import type { ModelImageInput } from './request-attachments.ts'
import { promptCharacters } from './run-response.ts'
import {
  contextMessages,
  entryMessages,
  heldBeforeCut,
  latestCompaction,
  modelContext,
} from './thread-projections.ts'
import type { HistoryEntry, ModelMessage } from './thread-projections.ts'
import type { ToolDefinition } from './tool-registry.ts'

type HistoryCompaction = Extract<ThreadEventData, { _tag: 'HistoryCompacted' }>

type CompactionInput = {
  readonly events: ReadonlyArray<ThreadEvent>
  readonly runId: RunId
  readonly model: Pick<ModelCapability, 'id' | 'contextWindow'> & ModelImageInput
  readonly systemPrompt: string
  readonly tools: ReadonlyArray<ToolDefinition>
  readonly fileOperations: FileOperations
  readonly reason: HistoryCompaction['reason']
}

const triggerFraction = 0.8
const compactionWindowLimit = 250_000
const retainedFraction = 0.5
const summaryFraction = 0.02
const assumedCharactersPerToken = 4
const assumedFraction = 0.05
const summaryBudget = { minimum: 1000, maximum: 32_000 }

const inlineImageTokens = 1600

const requestSize = (messages: ReadonlyArray<ModelMessage>) => {
  let images = 0

  const text = messages.map((message) => {
    if (message._tag !== 'UserMessage') {
      return message
    }

    images += message.attachments.length

    return { _tag: message._tag, text: message.text }
  })

  return { characters: JSON.stringify(text).length, imageTokens: images * inlineImageTokens }
}

const measuredMessages = (
  events: ReadonlyArray<ThreadEvent>,
  measured: Extract<ThreadEvent, { _tag: 'ResponseEnded' }>,
  model: ModelImageInput,
) => {
  const measuredEvents = events.filter(({ sequence }) => sequence <= measured.sequence)

  const context = projectRequestInput(
    modelContext(measuredEvents),
    model,
    withheldThrough(measuredEvents),
  )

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

  const request = requestSize(
    contextMessages(projectRequestInput(context, model, withheldThrough(events))),
  )

  if (!measured) {
    return {
      tokens:
        Math.ceil((prompt + request.characters) / assumedCharactersPerToken) + request.imageTokens,
      charactersPerToken: assumedCharactersPerToken,
    }
  }

  const { input, output, cacheRead, cacheWrite } = measured.usage
  const used = input + output + cacheRead + cacheWrite
  const sent = requestSize(measuredMessages(events, measured, model))
  const textTokens = Math.max(0, used - sent.imageTokens)
  const sentCharacters = measured.promptCharacters + sent.characters
  const assumed = model.contextWindow * assumedFraction

  const charactersPerToken =
    (sentCharacters + assumed * assumedCharactersPerToken) / (textTokens + assumed)

  return {
    tokens:
      Math.max(
        0,
        textTokens + Math.ceil((prompt + request.characters - sentCharacters) / charactersPerToken),
      ) + request.imageTokens,
    charactersPerToken,
  }
}

const cutCandidates = (
  tail: ReadonlyArray<HistoryEntry>,
  size: (entry: HistoryEntry) => number,
  retained: number,
  releasesHeld: boolean,
): ReadonlyArray<HistoryEntry> => {
  const lastResponse = tail.findLastIndex(({ _tag }) => _tag === 'Response')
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

export const compactionWindow = (model: Pick<ModelCapability, 'contextWindow'>) =>
  Math.min(model.contextWindow, compactionWindowLimit)

export const planCompaction = (
  input: CompactionInput,
  context = modelContext(input.events),
): Option.Option<HistoryCompaction> => {
  const { events, runId, model, reason, fileOperations } = input
  const { tokens, charactersPerToken } = estimateContext(input, context)
  const window = compactionWindow(model)

  if (reason === 'Trigger' && tokens < window * triggerFraction) {
    return Option.none()
  }

  const held = heldBeforeCut(events, runId)
  const through = withheldThrough(events)
  const projected = projectRequestInput(context, model, through)

  const contextCharacters = (value: typeof context) => {
    const size = requestSize(contextMessages(value))

    return size.characters + Math.ceil(size.imageTokens * charactersPerToken)
  }

  const entryTokens = (entry: HistoryEntry) => {
    const size = requestSize(entryMessages(entry))

    return Math.ceil(size.characters / charactersPerToken) + size.imageTokens
  }

  const heldTokens = [...projected.held, ...projected.tail]
    .filter(held)
    .reduce((sum, entry) => sum + entryTokens(entry), 0)

  const retained = retainedFraction * (reason === 'Overflow' ? Math.min(window, tokens) : window)

  const previous = latestCompaction(events)
  const before = contextCharacters(projected)

  const projectedCut = (cut: Parameters<typeof modelContext>[1]) =>
    projectRequestInput(modelContext(events, cut), model, through)

  const windowBudget = Math.min(
    summaryBudget.maximum,
    Math.max(summaryBudget.minimum, Math.floor(window * charactersPerToken * summaryFraction)),
  )

  const compact = ({ sequence: firstKept }: HistoryEntry): Option.Option<HistoryCompaction> => {
    const removed =
      before - contextCharacters(projectedCut(Option.some({ firstKept, runId, summary: '' })))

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

    return contextCharacters(projectedCut(Option.some(compaction))) < before
      ? Option.some(compaction)
      : Option.none()
  }

  return Option.firstSomeOf(
    cutCandidates(
      projected.tail,
      (entry) => (held(entry) ? 0 : entryTokens(entry)),
      retained - heldTokens,
      projected.held.some((entry) => !held(entry)),
    )
      .values()
      .map(compact),
  )
}
