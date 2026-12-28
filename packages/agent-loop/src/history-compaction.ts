import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { historyPrefix, operationalState } from './history-lineage.ts'
import { latestCompaction, latestInheritedCompaction, windowStart } from './history-scan.ts'
import { compileSummary } from './history-summary.ts'
import { heldBeforeCut, measuredContext, modelContext } from './model-context.ts'
import type { ModelCapability } from './model-provider.ts'
import { promptCharacters } from './prompt-characters.ts'
import { projectRequestInput, withheldThrough } from './request-attachments.ts'
import type { ModelImageInput } from './request-attachments.ts'
import { combinedSize, contextSize, requestSize } from './request-size.ts'
import type { RequestSize } from './request-size.ts'
import { entryMessages } from './thread-projections.ts'
import type { HistoryEntry, ModelContext } from './thread-projections.ts'
import type { FileOperations, ToolDefinition } from './tool-registry.ts'

type HistoryCompaction = Extract<ThreadEventData, { _tag: 'HistoryCompacted' }>

type InheritedSize = {
  readonly sent: RequestSize
  readonly request: RequestSize
  readonly guided: boolean
  readonly charactersPerToken: number
}

export type CompactionInput = {
  readonly adaptiveCompaction?: boolean
  readonly inherited?: InheritedSize | undefined
  readonly events: ReadonlyArray<ThreadEvent>
  readonly runId: RunId
  readonly model: Pick<ModelCapability, 'id' | 'contextWindow'> & ModelImageInput
  readonly systemPrompt: string
  readonly tools: ReadonlyArray<ToolDefinition>
  readonly hasRecall?: boolean
  readonly memoryCharacters?: number
  readonly fileOperations: FileOperations
  readonly reason: HistoryCompaction['reason']
}

const recallGuidance = [
  '\n\nHistory is compacted. The summary may be stale. Verify older facts in exec before using them or declaring them missing.',
  'Use one distinctive name from the request, then any alias it reveals. Results include user messages, possible corrections and tool output in order. Stop when the evidence is sufficient.',
  'text(await tools.recall("subject"))',
].join('\n')

export const recallInstructions = (context: ModelContext, hasRecall = false, inherited = false) =>
  hasRecall && (inherited || Option.isSome(context.summary)) && !context.omitRecallGuidance
    ? recallGuidance
    : ''

export const triggerFraction = 0.8
const compactionWindowLimit = 500_000
const retainedFraction = 0.5
const summaryFraction = 0.02
export const assumedCharactersPerToken = 4
const assumedFraction = 0.05
const summaryBudget = { minimum: 1000, maximum: 32_000 }

const eventsBefore = (events: ReadonlyArray<ThreadEvent>, sequence: number) => {
  const end = windowStart(events, sequence)

  if (!operationalState(events)?.ordered) {
    for (let index = 0; index < end; index += 1) {
      if ((events[index]?.sequence ?? Number.NEGATIVE_INFINITY) >= sequence) {
        return events.filter((event) => event.sequence < sequence)
      }
    }
  }

  return historyPrefix(events, end)
}

const measuredSize = (
  events: ReadonlyArray<ThreadEvent>,
  measured: Extract<ThreadEvent, { _tag: 'ResponseEnded' }>,
  model: ModelImageInput,
  tail: ReadonlyArray<HistoryEntry>,
) => {
  const answered = tail.findLast(
    (entry) => entry._tag === 'Response' && entry.response.responseId === measured.responseId,
  )

  const until = answered?.sequence ?? measured.sequence
  const measuredEvents = eventsBefore(events, until)

  const context = projectRequestInput(
    measuredContext(measuredEvents),
    model,
    withheldThrough(measuredEvents),
  )

  const sent = contextSize(context)

  return answered?._tag === 'Response' ? combinedSize(sent, requestSize([answered.response])) : sent
}

export type EstimateInput = Pick<
  CompactionInput,
  'events' | 'model' | 'systemPrompt' | 'tools' | 'hasRecall' | 'memoryCharacters' | 'inherited'
>

const measuredResponse = (events: ReadonlyArray<ThreadEvent>, model: string) => {
  const compacted = Math.max(
    Option.getOrUndefined(latestCompaction(events))?.sequence ?? 0,
    latestInheritedCompaction(events)?.sequence ?? 0,
  )

  return events.findLast(
    (event): event is Extract<ThreadEvent, { _tag: 'ResponseEnded' }> =>
      event._tag === 'ResponseEnded' &&
      event.model === model &&
      event.sequence > compacted &&
      event.usage.input + event.usage.cacheRead + event.usage.cacheWrite > 0,
  )
}

const estimatedPrompt = (
  { systemPrompt, tools, hasRecall, memoryCharacters = 0, inherited }: EstimateInput,
  context: ModelContext,
) =>
  memoryCharacters +
  promptCharacters({
    systemPrompt: systemPrompt + recallInstructions(context, hasRecall, inherited?.guided),
    tools,
  })

export const estimateContext = (source: EstimateInput, context = modelContext(source.events)) => {
  const { events, model, inherited } = source
  const prompt = estimatedPrompt(source, context)
  const own = contextSize(projectRequestInput(context, model, withheldThrough(events)))
  const request = inherited ? combinedSize(inherited.request, own) : own
  const measured = measuredResponse(events, model.id)

  if (!measured) {
    const charactersPerToken = inherited?.charactersPerToken ?? assumedCharactersPerToken

    return {
      tokens: Math.ceil((prompt + request.characters) / charactersPerToken) + request.imageTokens,
      charactersPerToken,
    }
  }

  const { input, output, cacheRead, cacheWrite } = measured.usage
  const used = input + output + cacheRead + cacheWrite
  const ownSent = measuredSize(events, measured, model, context.tail)
  const sent = inherited ? combinedSize(inherited.sent, ownSent) : ownSent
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

export const summaryCharacters = (window: number, charactersPerToken: number) =>
  Math.min(
    summaryBudget.maximum,
    Math.max(summaryBudget.minimum, Math.floor(window * charactersPerToken * summaryFraction)),
  )

const triggerTokens = ({ model, events }: CompactionInput, window: number) => {
  const previous = events.findLast(
    (event) =>
      event._tag === 'HistoryCompacted' ||
      event._tag === 'InheritedHistoryCompacted' ||
      (event._tag === 'ResponseEnded' && event.model === model.id),
  )

  const output = previous?._tag === 'ResponseEnded' ? previous.usage.output : 0

  return Math.max(
    window * 0.55,
    Math.min(window * triggerFraction, window - Math.ceil(output * 1.25)),
  )
}

export const compactionTrigger = (input: CompactionInput, window: number) =>
  input.adaptiveCompaction ? triggerTokens(input, window) : window * triggerFraction

export const retainedTokens = (
  { adaptiveCompaction, reason }: CompactionInput,
  window: number,
  tokens: number,
  trigger: number,
) => {
  const target = retainedFraction * (reason === 'Overflow' ? Math.min(window, tokens) : window)

  return adaptiveCompaction ? Math.min(trigger * 0.65, target) : target
}

export const planCompaction = (
  input: CompactionInput,
  context = modelContext(input.events),
): Option.Option<HistoryCompaction> => {
  const { events, runId, model, reason, fileOperations } = input
  const { tokens, charactersPerToken } = estimateContext(input, context)
  const window = compactionWindow(model)

  const trigger = compactionTrigger(input, window)

  if (reason === 'Trigger' && tokens < trigger) {
    return Option.none()
  }

  const held = heldBeforeCut(events, runId)
  const through = withheldThrough(events)
  const projected = projectRequestInput(context, model, through)

  const contextCharacters = (value: typeof context) => {
    const size = contextSize(value)
    const guidance = recallInstructions(value, input.hasRecall, input.inherited?.guided)

    return size.characters + guidance.length + Math.ceil(size.imageTokens * charactersPerToken)
  }

  const entryTokens = (entry: HistoryEntry) => {
    const size = requestSize(entryMessages(entry))

    return Math.ceil(size.characters / charactersPerToken) + size.imageTokens
  }

  const heldTokens = [...projected.held, ...projected.tail]
    .filter(held)
    .reduce((sum, entry) => sum + entryTokens(entry), 0)

  const retained = retainedTokens(input, window, tokens, trigger)

  const previous = latestCompaction(events)
  const before = contextCharacters(projected)

  const projectedCut = (cut: Parameters<typeof modelContext>[1]) =>
    projectRequestInput(modelContext(events, cut), model, through)

  const windowBudget = summaryCharacters(window, charactersPerToken)

  const compact = (
    { sequence: firstKept }: HistoryEntry,
    omitRecallGuidance: boolean,
  ): Option.Option<HistoryCompaction> => {
    const cut = {
      firstKept,
      runId,
      ...(omitRecallGuidance && { omitRecallGuidance: true as const }),
    }

    const removed = before - contextCharacters(projectedCut(Option.some({ ...cut, summary: '' })))

    const budget = Math.min(windowBudget, removed - 1)

    if (budget <= 0) {
      return Option.none()
    }

    const compiled = compileSummary({
      heldBy: runId,
      events,
      from: Option.match(previous, { onNone: () => 1, onSome: (event) => event.firstKept }),
      until: firstKept,
      fileOperations,
      ...Option.match(previous, {
        onNone: () => ({}),
        onSome: (event) => ({ releasedFrom: event.runId }),
      }),
      stored: Option.getOrElse(previous, () => ({ excerpts: [], dropped: 0 })),
      budget,
    })

    const compaction: HistoryCompaction = {
      _tag: 'HistoryCompacted',
      reason,
      ...cut,
      ...compiled,
    }

    return contextCharacters(projectedCut(Option.some(compaction))) < before
      ? Option.some(compaction)
      : Option.none()
  }

  const candidates = cutCandidates(
    projected.tail,
    (entry) => (held(entry) ? 0 : entryTokens(entry)),
    retained - heldTokens,
    projected.held.some((entry) => !held(entry)),
  )

  const choose = (omitGuidance: boolean) =>
    Option.firstSomeOf(candidates.values().map((entry) => compact(entry, omitGuidance)))

  const planned = choose(false)

  return Option.isNone(planned) && reason === 'Overflow' && input.hasRecall ? choose(true) : planned
}
