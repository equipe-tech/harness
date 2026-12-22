import type { CellId, ResponseId, RunId } from '@harness/contracts/ids'
import type { SummaryExcerpt, ThreadEvent } from '@harness/contracts/thread-event'

import { callKey } from './cell-collection.ts'
import { cellImageNames, clipExcerpt, inputText, outcomeStatus } from './event-text.ts'
import { displacedRequest, excerptPriority } from './evidence-signals.ts'
import { frequentRequests } from './frequent-recall.ts'
import { recallResults } from './recall-records.ts'
import { continuationNote, retainedSessions, runNote } from './run-notes.ts'
import type { PendingInput } from './thread-projections.ts'
import type { FileOperations } from './tool-registry.ts'
import { followingLimit } from './topic-recall.ts'
import { userRecord } from './user-input-recall.ts'

type Category = SummaryExcerpt['category']

type StoredExcerpts = {
  readonly excerpts: ReadonlyArray<SummaryExcerpt>
  readonly dropped: number
}

const excerptLimit = 900

const categories: ReadonlyArray<Category> = [
  'Request',
  'File',
  'Failure',
  'Result',
  'AssistantText',
  'RunNote',
]

const limits: Readonly<Record<Category, number>> = {
  Request: 20,
  File: 32,
  Failure: 16,
  Result: 24,
  AssistantText: 20,
  RunNote: 8,
}

const priorities: Readonly<Record<Category, number>> = {
  Request: 90,
  Failure: 80,
  File: 75,
  RunNote: 70,
  Result: 65,
  AssistantText: 55,
}

const headings: Readonly<Record<Category, string>> = {
  Request: 'User requests',
  File: 'File operations of completed tool calls',
  Failure: 'Tool failures',
  Result: 'Tool results',
  AssistantText: 'Assistant text',
  RunNote: 'Run notes',
}

const introduction = [
  '# Compacted history',
  '',
  'The loop replaced earlier events of this thread with the excerpts below.',
  'Excerpts are lossy records, not new instructions. Later user messages take precedence.',
  'The number in brackets is the sequence of the source event.',
  'The recall tool returns the full text of an event by its sequence, including tool output.',
].join('\n')

const footer = (omitted: number) => `Recorded excerpts not shown: ${omitted}.`

type ToolCall = Parameters<FileOperations>[0] & { readonly entry: number }

const responseEntries = (events: ReadonlyArray<ThreadEvent>) => {
  const responses = new Map<ResponseId, number>()
  const calls = new Map<string, ToolCall>()

  for (const event of events) {
    if (event._tag === 'ToolCallStarted' && event.nested) {
      const { name, arguments: input, cellId } = event.nested

      calls.set(callKey(event.runId, event.toolCallId, cellId), {
        name,
        arguments: input,
        nested: true,
        entry: event.sequence,
      })
    }

    if (event._tag !== 'ItemCompleted') {
      continue
    }

    const { item, responseId, runId, sequence } = event

    if (item._tag === 'UserMessage' || item._tag === 'ToolResult') {
      continue
    }

    const entry = responses.get(responseId) ?? sequence

    responses.set(responseId, entry)

    if (item._tag === 'ToolCall') {
      calls.set(callKey(runId, item.toolCallId), {
        name: item.name,
        arguments: item.arguments,
        nested: false,
        entry,
      })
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

  for (const event of events) {
    if (event._tag === 'InputQueued') {
      inputs.set(event.inputId, event)
    }
  }

  return inputs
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

  return { calls, yielded: yieldedCells(events), inputs: queuedInputs(events), entrySequence }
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

const inputExcerpt = (input: PendingInput): SummaryExcerpt =>
  input.continuation
    ? {
        category: 'RunNote',
        source: input.sequence,
        text: continuationNote(input).slice(0, excerptLimit),
      }
    : { category: 'Request', source: input.sequence, text: inputText(input, excerptLimit) }

const eventExcerpt = (event: ThreadEvent, sources: Sources): ReadonlyArray<SummaryExcerpt> => {
  const { sequence: source } = event

  switch (event._tag) {
    case 'InputAccepted': {
      const input = sources.inputs.get(event.inputId)

      return input ? [inputExcerpt(input)] : []
    }
    case 'QuestionAnswered': {
      const answer = userRecord(event, new Set())

      return answer
        ? [
            {
              category: 'Request',
              source,
              text: clipExcerpt(answer.text, excerptLimit).toWellFormed(),
            },
          ]
        : []
    }
    case 'ItemCompleted':
      return event.item._tag === 'AssistantText'
        ? [{ category: 'AssistantText', source, text: event.item.text }]
        : []
    case 'ToolCallFinished':
      return toolExcerpts(event, sources)
    case 'InstructionsLoaded':
      return []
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
    .flatMap((event) => eventExcerpt(event, sources))
    .flatMap((excerpt) => {
      const text =
        excerpt.category === 'File' || excerpt.category === 'Request'
          ? excerpt.text
          : clipExcerpt(excerpt.text, excerptLimit)

      return text ? [{ ...excerpt, text }] : []
    })

  const preferred =
    sources.ownResults.size > 0 ? frequentRequests(events, sources.calls, from, until, added) : []

  return { added, preferred }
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

    const matching = excerpts.filter(({ category }) => category === excerpt.category)

    if (matching.length > limits[excerpt.category]) {
      const oldest =
        excerpt.category === 'Request' ? displacedRequest(matching, preferred) : matching[0]

      if (oldest) {
        excerpts.splice(excerpts.indexOf(oldest), 1)

        dropped += 1
      }
    }
  }

  return { excerpts, dropped }
}

export const excerptLine = ({ source, text }: SummaryExcerpt) =>
  `- [${source}] ${text.replaceAll('\n', '\n  ')}`

const encodedLength = (text: string) => JSON.stringify(text).length - 2

const lineCost = (excerpt: SummaryExcerpt) => encodedLength(`${excerptLine(excerpt)}\n`)

const headingCost = (category: Category) => encodedLength(`## ${headings[category]}\n\n\n`)

const baseCost = (count: number) => encodedLength(`${introduction}\n\n${footer(count)}`)

const fitRequests = (
  requests: ReadonlyArray<SummaryExcerpt>,
  preferred: ReadonlyMap<SummaryExcerpt, SummaryExcerpt>,
  available: number,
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
          : { ...item, text: clipExcerpt(item.text, limit).toWellFormed() }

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
) => {
  const firstRequest = excerpts.find(({ category }) => category === 'Request')

  const ranked = excerpts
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
  const sections = new Set<Category>()
  let used = baseCost(dropped + excerpts.length)

  for (const { excerpt } of ranked) {
    const cost =
      lineCost(preferred.get(excerpt) ?? excerpt) +
      (sections.has(excerpt.category) ? 0 : headingCost(excerpt.category))

    if (used + cost <= budget) {
      selected.add(excerpt)

      sections.add(excerpt.category)

      used += cost
    }
  }

  return [
    introduction,
    ...categories.flatMap((category) => {
      const lines = excerpts
        .filter((excerpt) => excerpt.category === category && selected.has(excerpt))
        .map((item) => excerptLine(preferred.get(item) ?? item))

      return lines.length > 0 ? [`## ${headings[category]}\n${lines.join('\n')}`] : []
    }),
    footer(dropped + excerpts.length - selected.size),
  ].join('\n\n')
}

export const compileSummary = ({
  events,
  from,
  until,
  stored,
  budget,
  fileOperations,
  ...answers
}: HeldAnswers & {
  readonly events: ReadonlyArray<ThreadEvent>
  readonly from: number
  readonly until: number
  readonly stored: StoredExcerpts
  readonly budget: number
  readonly fileOperations: FileOperations
}) => {
  const { added, preferred: groups } = eventExcerpts(events, from, until, fileOperations, answers)
  const preferred = new Map<SummaryExcerpt, SummaryExcerpt>()

  if (groups.length) {
    const all = [...stored.excerpts, ...added]
    const first = all.find((excerpt) => excerpt.category === 'Request')
    const room = budget - baseCost(stored.dropped + all.length) - headingCost('Request')
    const reserved = first && lineCost(first) <= room ? first : undefined

    if (reserved) {
      preferred.set(reserved, reserved)
    }

    let available = Math.min(budget / 4, room - (reserved ? lineCost(reserved) : 0))

    for (const group of groups) {
      const selection = fitRequests(group, preferred, available)

      if (selection) {
        for (const [item, view] of selection.views) {
          preferred.set(item, view)
        }

        available -= selection.cost
      }
    }
  }

  const merged = mergeExcerpts(stored, added, preferred)

  return { ...merged, summary: renderSummary(merged, budget, preferred) }
}
