import type { CellId, ResponseId, RunId } from '@harness/contracts/ids'
import type { SummaryExcerpt, ThreadEvent } from '@harness/contracts/thread-event'

import { callKey } from './cell-collection.ts'
import {
  cellImageNames,
  clipExcerpt,
  inputExcerpt,
  requestPreview,
  outcomeStatus,
} from './event-text.ts'
import { displacedRequest, excerptPriority } from './evidence-signals.ts'
import { frequentRequests } from './frequent-recall.ts'
import { definedCall } from './instruction-paths.ts'
import { noticeExcerpt } from './notice-text.ts'
import { recallResults } from './recall-records.ts'
import { retainedSessions, runNote } from './run-notes.ts'
import {
  baseCost,
  headingCost,
  lineCost,
  newestNotices,
  sectionOf,
  summaryText,
} from './summary-text.ts'
import type { Section } from './summary-text.ts'
import type { PendingInput } from './thread-projections.ts'
import type { FileOperations } from './tool-registry.ts'
import { followingLimit } from './topic-recall.ts'
import { userRecord } from './user-input-recall.ts'

type StoredExcerpts = {
  readonly excerpts: ReadonlyArray<SummaryExcerpt>
  readonly dropped: number
}

const excerptLimit = 900
const noticeLimit = 450
const noticeShare = 0.5

const limits: Readonly<Record<Section, number>> = {
  Request: 20,
  File: 32,
  Failure: 16,
  Result: 24,
  AssistantText: 20,
  RunNote: 8,
  Notice: 16,
}

const priorities: Readonly<Record<Section, number>> = {
  Request: 90,
  Failure: 80,
  File: 75,
  RunNote: 70,
  Notice: 70,
  Result: 65,
  AssistantText: 55,
}

type ToolCall = Parameters<FileOperations>[0] & { readonly entry: number }

const responseEntries = (events: ReadonlyArray<ThreadEvent>) => {
  const responses = new Map<ResponseId, number>()
  const calls = new Map<string, ToolCall>()

  for (const event of events) {
    let entry = event.sequence

    if (
      event._tag === 'ItemCompleted' &&
      event.item._tag !== 'UserMessage' &&
      event.item._tag !== 'ToolResult'
    ) {
      entry = responses.get(event.responseId) ?? entry

      responses.set(event.responseId, entry)
    }

    const defined = definedCall(event)

    if (defined) {
      calls.set(defined[0], { ...defined[1], entry })
    }
  }

  return { responses, calls }
}

const yieldedCells = (events: ReadonlyArray<ThreadEvent>) => {
  const running = new Map<CellId, string>()
  const yielded = new Map<string, CellId>()

  for (const event of events) {
    if (event._tag === 'CellStarted') {
      running.set(event.cellId, callKey(event.runId, event.toolCallId))
    } else if (event._tag === 'CellEnded') {
      running.delete(event.cellId)
    } else if (event._tag === 'ToolCallFinished' && !event.nested) {
      const key = callKey(event.runId, event.toolCallId)

      if (event.cellDelivery?.status === 'Yielded') {
        yielded.set(key, event.cellDelivery.cellId)
      }

      for (const [cellId, owner] of running) {
        if (owner === key) {
          yielded.set(key, cellId)
        }
      }
    }
  }

  return yielded
}

const queuedInputs = (events: ReadonlyArray<ThreadEvent>) => {
  const inputs = new Map<PendingInput['inputId'], PendingInput>()
  const mentioned = new Map<number, PendingInput>()

  for (const event of events) {
    if (event._tag === 'InputQueued') {
      inputs.set(event.inputId, event)

      if (event.mentions.length) {
        mentioned.set(event.sequence, event)
      }
    }
  }

  return { inputs, mentioned }
}

const indexEvents = (events: ReadonlyArray<ThreadEvent>) => {
  const { responses, calls } = responseEntries(events)

  const entrySequence = (event: ThreadEvent) => {
    if (event._tag === 'ItemCompleted') {
      return responses.get(event.responseId) ?? event.sequence
    }

    if (event._tag === 'ToolCallFinished' && !event.nested) {
      return calls.get(callKey(event.runId, event.toolCallId))?.entry ?? event.sequence
    }

    return event.sequence
  }

  return { calls, yielded: yieldedCells(events), ...queuedInputs(events), entrySequence }
}

type Sources = ReturnType<typeof indexEvents> & {
  readonly fileOperations: FileOperations
  readonly ownResults: ReadonlySet<string>
  readonly sessions: ReturnType<typeof retainedSessions>
}

const resultExcerpt = (
  { sequence, outcome, cellDelivery }: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>,
  call: ToolCall | undefined,
  cellId: CellId | undefined,
): SummaryExcerpt => {
  return {
    category: outcome._tag === 'Completed' ? 'Result' : 'Failure',
    source: sequence,
    text: [
      `${call?.name ?? 'tool'}: ${outcomeStatus(outcome)}`,
      ...(cellId ? [`with yielded cell ${cellId}`] : []),
      ...cellImageNames(cellDelivery),
    ].join(' '),
  }
}

const toolExcerpts = (
  event: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>,
  { calls, yielded, fileOperations, ownResults }: Sources,
): ReadonlyArray<SummaryExcerpt> => {
  const key = callKey(event.runId, event.toolCallId, event.nested?.cellId)
  const call = calls.get(key)

  if (ownResults.has(key)) {
    return event.cellDelivery?.images?.length ? [resultExcerpt(event, call, undefined)] : []
  }

  const files =
    call && event.outcome._tag === 'Completed'
      ? fileOperations(call).map(({ operation, path }): SummaryExcerpt => ({
          category: 'File',
          source: event.sequence,
          text: `${operation === 'Read' ? 'read' : 'changed'}: ${JSON.stringify(path)}`,
        }))
      : []

  return event.nested ? files : [resultExcerpt(event, call, yielded.get(key)), ...files]
}

const answerExcerpts = (
  event: Extract<ThreadEvent, { _tag: 'QuestionAnswered' }>,
): ReadonlyArray<SummaryExcerpt> => {
  const answer = userRecord(event, new Set())

  return answer
    ? [
        {
          category: 'Request',
          source: event.sequence,
          text: clipExcerpt(answer.text, excerptLimit).toWellFormed(),
        },
      ]
    : []
}

const eventExcerpt = (event: ThreadEvent, sources: Sources): ReadonlyArray<SummaryExcerpt> => {
  const { sequence: source } = event

  switch (event._tag) {
    case 'InputAccepted': {
      const input = sources.inputs.get(event.inputId)

      return input ? [inputExcerpt(input, excerptLimit)] : []
    }
    case 'QuestionAnswered':
      return answerExcerpts(event)
    case 'ItemCompleted':
      return event.item._tag === 'AssistantText'
        ? [{ category: 'AssistantText', source, text: event.item.text }]
        : []
    case 'ToolCallFinished':
      return toolExcerpts(event, sources)
    case 'ThreadNoticeRead':
      return [
        { category: 'RunNote', notice: true, source, text: noticeExcerpt(event, noticeLimit) },
      ]
    default: {
      const note = runNote(event, sources.sessions)

      return note ? [{ category: 'RunNote', source, text: note.message.text }] : []
    }
  }
}

type HeldAnswers = {
  readonly heldBy?: RunId
  readonly releasedFrom?: RunId
}

const unsummarized = new Set<ThreadEvent['_tag']>(['InstructionsLoaded', 'ParentObserved'])

const eventExcerpts = (
  events: ReadonlyArray<ThreadEvent>,
  from: number,
  until: number,
  fileOperations: FileOperations,
  { heldBy, releasedFrom }: HeldAnswers,
) => {
  const sources = {
    ...indexEvents(events),
    fileOperations,
    ownResults: recallResults(events),
    sessions: retainedSessions(events),
  }

  const added = events
    .filter((event) => {
      const sequence = sources.entrySequence(event)

      if (event._tag === 'QuestionAnswered') {
        return (
          event.runId !== heldBy &&
          sequence < until &&
          (sequence >= from || event.runId === releasedFrom)
        )
      }

      return sequence >= from && sequence < until
    })
    .flatMap((event) => (unsummarized.has(event._tag) ? [] : eventExcerpt(event, sources)))
    .flatMap((excerpt) => {
      const text =
        excerpt.category === 'File' || excerpt.category === 'Request'
          ? excerpt.text
          : clipExcerpt(excerpt.text, excerptLimit)

      return text ? [{ ...excerpt, text }] : []
    })

  const preferred =
    sources.ownResults.size > 0 ? frequentRequests(events, sources.calls, from, until, added) : []

  return { added, preferred, mentioned: sources.mentioned }
}

const mergeExcerpts = (
  stored: StoredExcerpts,
  added: ReadonlyArray<SummaryExcerpt>,
  preferred: ReadonlyMap<SummaryExcerpt, SummaryExcerpt>,
) => {
  const excerpts = [...stored.excerpts]
  let { dropped } = stored

  for (const excerpt of added) {
    const repeated =
      excerpt.category === 'File'
        ? excerpts.findIndex(({ category, text }) => category === 'File' && text === excerpt.text)
        : -1

    if (repeated >= 0) {
      excerpts.splice(repeated, 1)
    }

    excerpts.push(excerpt)

    const section = sectionOf(excerpt)
    const matching = excerpts.filter((item) => sectionOf(item) === section)

    if (matching.length > limits[section]) {
      const oldest = section === 'Request' ? displacedRequest(matching, preferred) : matching[0]

      if (oldest) {
        excerpts.splice(excerpts.indexOf(oldest), 1)

        dropped += 1
      }
    }
  }

  return { excerpts, dropped }
}

const fitRequests = (
  requests: ReadonlyArray<SummaryExcerpt>,
  preferred: ReadonlyMap<SummaryExcerpt, SummaryExcerpt>,
  available: number,
  mentioned: ReadonlyMap<number, PendingInput>,
) => {
  for (const limit of [Infinity, followingLimit, followingLimit / 2]) {
    const views = new Map<SummaryExcerpt, SummaryExcerpt>()
    let cost = 0

    for (const item of requests) {
      const previous = preferred.get(item)
      const direct = item === requests[0]

      if (previous && (!direct || previous === item)) {
        continue
      }

      const view =
        direct || item.text.length <= limit
          ? item
          : requestPreview(item, limit, mentioned.get(item.source))

      views.set(item, view)

      cost += lineCost(view) - (previous ? lineCost(previous) : 0)
    }

    if (cost <= available) {
      return { views, cost }
    }
  }

  return undefined
}

const renderSummary = (
  { excerpts, dropped }: StoredExcerpts,
  budget: number,
  preferred: ReadonlyMap<SummaryExcerpt, SummaryExcerpt>,
  thread: string | undefined,
) => {
  const firstRequest = excerpts.find(({ category }) => category === 'Request')

  const pinned = (excerpt: SummaryExcerpt) => excerpt === firstRequest || preferred.has(excerpt)

  const ranked = excerpts
    .filter(({ notice }) => !notice)
    .map((excerpt, index) => ({
      excerpt,
      index,
      score:
        excerpt === firstRequest
          ? Number.POSITIVE_INFINITY
          : preferred.has(excerpt)
            ? Number.MAX_VALUE
            : priorities[excerpt.category] +
              excerptPriority(excerpt) * 8 +
              (index / excerpts.length) * 20,
    }))
    .toSorted((left, right) => right.score - left.score || right.index - left.index)

  const selected = new Set<SummaryExcerpt>()
  const shown = new Set<Section>()
  let used = baseCost(dropped + excerpts.length, thread)

  const costOf = (excerpt: SummaryExcerpt) => {
    const section = sectionOf(excerpt)

    return (
      lineCost(preferred.get(excerpt) ?? excerpt) + (shown.has(section) ? 0 : headingCost(section))
    )
  }

  const select = (excerpt: SummaryExcerpt) => {
    used += costOf(excerpt)

    selected.add(excerpt)

    shown.add(sectionOf(excerpt))
  }

  const fill = (first: boolean) => {
    for (const { excerpt } of ranked) {
      if (pinned(excerpt) === first && used + costOf(excerpt) <= budget) {
        select(excerpt)
      }
    }
  }

  fill(true)

  newestNotices(excerpts, Math.min(budget * noticeShare, budget - used)).forEach(select)

  fill(false)

  return summaryText(
    excerpts
      .filter((excerpt) => selected.has(excerpt))
      .map((excerpt) => preferred.get(excerpt) ?? excerpt),
    dropped + excerpts.length - selected.size,
    thread,
  )
}

export const compileSummary = ({
  events,
  from,
  until,
  stored,
  budget,
  fileOperations,
  thread,
  ...answers
}: HeldAnswers & {
  readonly events: ReadonlyArray<ThreadEvent>
  readonly from: number
  readonly until: number
  readonly stored: StoredExcerpts
  readonly budget: number
  readonly fileOperations: FileOperations
  readonly thread?: string
}) => {
  const {
    added,
    preferred: groups,
    mentioned,
  } = eventExcerpts(events, from, until, fileOperations, answers)

  const preferred = new Map<SummaryExcerpt, SummaryExcerpt>()

  if (groups.length) {
    const all = [...stored.excerpts, ...added]
    const first = all.find((excerpt) => excerpt.category === 'Request')
    const room = budget - baseCost(stored.dropped + all.length, thread) - headingCost('Request')
    const reserved = first && lineCost(first) <= room ? first : undefined

    if (reserved) {
      preferred.set(reserved, reserved)
    }

    let available = Math.min(budget / 4, room - (reserved ? lineCost(reserved) : 0))

    for (const group of groups) {
      const selection = fitRequests(group, preferred, available, mentioned)

      if (selection) {
        for (const [item, view] of selection.views) {
          preferred.set(item, view)
        }

        available -= selection.cost
      }
    }
  }

  const merged = mergeExcerpts(stored, added, preferred)

  return { ...merged, summary: renderSummary(merged, budget, preferred, thread) }
}
