import type { RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { callKey } from './cell-collection.ts'
import { appendContext, contextPrefix } from './context-prefix.ts'
import {
  acceptedEntries,
  completeEntries,
  draftCalls,
  earlierDrafts,
  windowEntries,
} from './history-entries.ts'
import type { DraftEntry } from './history-entries.ts'
import { historyFacts, latestCompaction, windowStart } from './history-scan.ts'
import type { HistoryFacts } from './history-scan.ts'
import type { HistoryEntry, ModelContext, ResponseItem } from './thread-projections.ts'
import { callProgress, modelToolHistory } from './tool-history.ts'
import type { ModelToolHistory } from './tool-history.ts'

type HistoryCut = Pick<
  Extract<ThreadEventData, { _tag: 'HistoryCompacted' }>,
  'firstKept' | 'summary' | 'runId' | 'omitRecallGuidance'
>

type Owners = ReadonlyMap<string, ToolCallId>

export { latestCompaction }

const heldOwners = (tools: ModelToolHistory, facts: HistoryFacts): Owners => {
  const owners = new Map(tools.held)

  for (const { owner, toolCallId } of facts.uncollected().values()) {
    owners.set(owner, toolCallId)
  }

  for (const { runId, toolCallId } of facts.answers) {
    owners.set(callKey(runId, toolCallId), toolCallId)
  }

  return owners
}

const ownsCall = (owners: Owners, runId: RunId, items: ReadonlyArray<ResponseItem>) =>
  items.some((item) => item._tag === 'ToolCall' && owners.has(callKey(runId, item.toolCallId)))

const holdsInput = (entry: Extract<HistoryEntry, { _tag: 'Message' }>, run: RunId) =>
  entry.runId === run &&
  (entry.message._tag === 'UserMessage' || entry.message.origin !== undefined)

const holdsDraft =
  (owners: Owners, compacting: RunId) =>
  (entry: DraftEntry): boolean =>
    entry._tag === 'Message'
      ? holdsInput(entry, compacting)
      : ownsCall(owners, entry.runId, entry.items)

export const heldBeforeCut = (events: ReadonlyArray<ThreadEvent>, compacting: RunId) => {
  const facts = historyFacts(events, { firstKept: Number.POSITIVE_INFINITY, runId: compacting }, 0)
  const tools = modelToolHistory(facts, callProgress(events, events.length))
  const owners = heldOwners(tools, facts)

  return (entry: HistoryEntry) =>
    entry._tag === 'Response'
      ? ownsCall(owners, entry.runId, entry.response.items)
      : holdsInput(entry, compacting)
}

const splitAtCut = (
  events: ReadonlyArray<ThreadEvent>,
  cut: HistoryCut,
  start: number,
  facts: HistoryFacts,
  tools: ModelToolHistory,
  recent: ReturnType<typeof windowEntries>,
) => {
  const owners = heldOwners(tools, facts)
  const held = holdsDraft(owners, cut.runId)
  const earlier = earlierDrafts(events, start, recent.responses, new Set(owners.values()))

  const kept = recent.entries.filter(
    (entry) => entry._tag !== 'ResponseDraft' || !earlier.has(entry.responseId),
  )

  const before = [
    ...acceptedEntries(events, facts.accepted, start),
    ...earlier.values().map(({ index, draft }) => ({ index, entry: draft })),
  ]
    .sort((left, right) => left.index - right.index)
    .map(({ entry }) => entry)

  return {
    held: [...before, ...kept.filter(({ sequence }) => sequence < cut.firstKept)].filter(held),
    tail: kept.filter(({ sequence }) => sequence >= cut.firstKept),
  }
}

const projectWindow = (
  events: ReadonlyArray<ThreadEvent>,
  start: number,
  facts: HistoryFacts,
  cut: Option.Option<HistoryCut>,
): ModelContext => {
  const window = Option.getOrUndefined(cut)
  const progress = callProgress(events, start)
  const tools = modelToolHistory(facts, progress)
  const recent = windowEntries(events, start, tools.notice)

  const { held, tail } =
    window === undefined
      ? { held: [], tail: recent.entries }
      : splitAtCut(events, window, start, facts, tools, recent)

  if (start > 0) {
    progress.resolve(draftCalls([...held, ...tail]))
  }

  return {
    summary: Option.map(cut, ({ summary }) => summary),
    ...(window?.omitRecallGuidance && { omitRecallGuidance: true }),
    held: completeEntries(held, tools),
    tail: completeEntries(tail, tools),
  }
}

const projectContext = (
  events: ReadonlyArray<ThreadEvent>,
  cut: Option.Option<HistoryCut>,
  purpose: 'Request' | 'Measurement',
): ModelContext => {
  const window = Option.getOrUndefined(cut)
  const bound = window === undefined ? 0 : windowStart(events, window.firstKept)
  const facts = historyFacts(events, window, bound)
  const reuse = contextPrefix(events, window, facts)
  const prior = reuse?.prefix

  const context = prior
    ? appendContext(prior.context, projectWindow(events, prior.source.length, facts, Option.none()))
    : projectWindow(events, facts.misplaced ? 0 : bound, facts, cut)

  if (!prior || purpose === 'Measurement') {
    reuse?.save(context)
  }

  return context
}

export const modelContext = (
  events: ReadonlyArray<ThreadEvent>,
  cut: Option.Option<HistoryCut> = latestCompaction(events),
) => projectContext(events, cut, 'Request')

export const measuredContext = (events: ReadonlyArray<ThreadEvent>) =>
  projectContext(events, latestCompaction(events), 'Measurement')
