import type { CellId, InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type {
  ResponseDecision,
  ThreadEvent,
  ThreadEventData,
} from '@harness/contracts/thread-event'
import type { TurnItem } from '@harness/contracts/turn-item'
import { Option } from 'effect'

import { callKey, collectableCells, uncollectedCells } from './cell-collection.ts'
import { continuationNote, retainedSessions, runNote } from './run-notes.ts'
import type { RetainedSessions } from './run-notes.ts'
import { projectPendingCalls, projectPendingQuestion, projectThreadRun } from './thread-status.ts'
import { modelToolHistory, toolProgress } from './tool-history.ts'
import type { ModelToolHistory } from './tool-history.ts'

export type PendingInput = Extract<ThreadEvent, { _tag: 'InputQueued' }>

export type ResponseItem = Extract<TurnItem, { _tag: 'AssistantText' | 'Reasoning' | 'ToolCall' }>

export type ModelMessage =
  | Extract<TurnItem, { _tag: 'UserMessage' }>
  | (Extract<TurnItem, { _tag: 'ToolResult' }> &
      Pick<Extract<ResponseItem, { _tag: 'ToolCall' }>, 'format'>)
  | { readonly _tag: 'RunNote'; readonly text: string }
  | {
      readonly _tag: 'ModelResponse'
      readonly responseId: ResponseId
      readonly items: ReadonlyArray<ResponseItem>
    }

export type HistoryEntry =
  | {
      readonly _tag: 'Message'
      readonly sequence: number
      readonly runId: RunId
      readonly message: Extract<ModelMessage, { _tag: 'UserMessage' | 'RunNote' }>
    }
  | {
      readonly _tag: 'Response'
      readonly sequence: number
      readonly runId: RunId
      readonly response: Extract<ModelMessage, { _tag: 'ModelResponse' }>
      readonly results: ReadonlyArray<Extract<ModelMessage, { _tag: 'ToolResult' }>>
    }

type HistoryCut = Pick<
  Extract<ThreadEventData, { _tag: 'HistoryCompacted' }>,
  'firstKept' | 'summary' | 'runId'
>

export type ModelContext = {
  readonly summary: Option.Option<string>
  readonly held: ReadonlyArray<HistoryEntry>
  readonly tail: ReadonlyArray<HistoryEntry>
}

type FinishedCall = Extract<ThreadEventData, { _tag: 'ToolCallFinished' }>

type ResponseDraft = {
  readonly _tag: 'ResponseDraft'
  readonly sequence: number
  readonly runId: RunId
  readonly responseId: ResponseId
  readonly items: Array<ResponseItem>
}

const responseEntry = (draft: ResponseDraft, tools: ModelToolHistory): HistoryEntry => {
  const results: Array<Extract<ModelMessage, { _tag: 'ToolResult' }>> = []

  for (const item of draft.items) {
    if (item._tag !== 'ToolCall') {
      continue
    }

    const outcome = tools.outcome(callKey(draft.runId, item.toolCallId))

    if (outcome) {
      const message = {
        _tag: 'ToolResult',
        toolCallId: item.toolCallId,
        outcome,
      } as const

      results.push(item.format ? { ...message, format: item.format } : message)
    }
  }

  return {
    _tag: 'Response',
    sequence: draft.sequence,
    runId: draft.runId,
    response: { _tag: 'ModelResponse', responseId: draft.responseId, items: draft.items },
    results,
  }
}

const inputMessage = (
  input: PendingInput,
): Extract<ModelMessage, { _tag: 'UserMessage' | 'RunNote' }> =>
  input.continuation
    ? { _tag: 'RunNote', text: continuationNote(input) }
    : {
        _tag: 'UserMessage',
        text: input.text,
        attachments: input.attachments,
        mentions: input.mentions,
      }

const historyNote = (
  event: ThreadEvent,
  sessions: RetainedSessions,
  notice: ModelToolHistory['notice'],
): ReturnType<typeof runNote> =>
  event._tag === 'ToolCallFinished' && event.sequence === notice?.sequence
    ? { runId: event.runId, message: { _tag: 'RunNote', text: notice.text } }
    : runNote(event, sessions)

const historyEntries = (
  events: ReadonlyArray<ThreadEvent>,
  tools: ModelToolHistory,
): ReadonlyArray<HistoryEntry> => {
  const inputs = new Map<PendingInput['inputId'], PendingInput>()
  const responses = new Map<ResponseId, ResponseDraft>()
  const history: Array<Extract<HistoryEntry, { _tag: 'Message' }> | ResponseDraft> = []
  const sessions = retainedSessions(events)

  for (const event of events) {
    const { sequence } = event

    if (event._tag === 'InputQueued') {
      inputs.set(event.inputId, event)
    }

    if (event._tag === 'InputAccepted') {
      const input = inputs.get(event.inputId)

      if (input) {
        history.push({
          _tag: 'Message',
          sequence,
          runId: event.runId,
          message: inputMessage(input),
        })

        inputs.delete(event.inputId)
      }
    }

    const note = historyNote(event, sessions, tools.notice)

    if (note) {
      history.push({ _tag: 'Message', sequence, runId: note.runId, message: note.message })
    }

    if (event._tag !== 'ItemCompleted') {
      continue
    }

    const { item, responseId, runId } = event

    if (item._tag === 'UserMessage' || item._tag === 'ToolResult') {
      continue
    }

    const response = responses.get(responseId)

    if (response) {
      response.items.push(item)
    } else {
      const draft: ResponseDraft = {
        _tag: 'ResponseDraft',
        sequence,
        runId,
        responseId,
        items: [item],
      }

      responses.set(responseId, draft)

      history.push(draft)
    }
  }

  return history.map((entry) =>
    entry._tag === 'ResponseDraft' ? responseEntry(entry, tools) : entry,
  )
}

const liveCells = (events: ReadonlyArray<ThreadEvent>) => {
  const live = new Map<CellId, Extract<ThreadEvent, { _tag: 'CellStarted' }>>()

  for (const event of events) {
    if (event._tag === 'CellStarted') {
      live.set(event.cellId, event)
    } else if (event._tag === 'CellEnded') {
      live.delete(event.cellId)
    }
  }

  return live
}

export const latestCompaction = (events: ReadonlyArray<ThreadEvent>) =>
  Option.fromUndefinedOr(
    events.findLast(
      (event): event is Extract<ThreadEvent, { _tag: 'HistoryCompacted' }> =>
        event._tag === 'HistoryCompacted',
    ),
  )

export const heldBeforeCut = (
  events: ReadonlyArray<ThreadEvent>,
  compacting: RunId,
  workers = modelToolHistory(events).held,
) => {
  const owners = collectableCells(events).union(workers)

  for (const event of events) {
    if (event._tag === 'QuestionAnswered' && event.runId === compacting) {
      owners.add(callKey(event.runId, event.toolCallId))
    }
  }

  return (entry: HistoryEntry) =>
    entry._tag === 'Response'
      ? entry.response.items.some(
          (item) => item._tag === 'ToolCall' && owners.has(callKey(entry.runId, item.toolCallId)),
        )
      : entry.message._tag === 'UserMessage' && entry.runId === compacting
}

export const modelContext = (
  events: ReadonlyArray<ThreadEvent>,
  cut: Option.Option<HistoryCut> = latestCompaction(events),
): ModelContext => {
  const tools = modelToolHistory(events)
  const entries = historyEntries(events, tools)

  if (Option.isNone(cut)) {
    return { summary: Option.none(), held: [], tail: entries }
  }

  const { firstKept, summary, runId } = cut.value
  const held = heldBeforeCut(events, runId, tools.held)

  return {
    summary: Option.some(summary),
    held: entries.filter((entry) => entry.sequence < firstKept && held(entry)),
    tail: entries.filter((entry) => entry.sequence >= firstKept),
  }
}

export const entryMessages = (entry: HistoryEntry): ReadonlyArray<ModelMessage> =>
  entry._tag === 'Response' ? [entry.response, ...entry.results] : [entry.message]

export const contextMessages = ({
  summary,
  held,
  tail,
}: ModelContext): ReadonlyArray<ModelMessage> => {
  const messages = [...held, ...tail].flatMap(entryMessages)

  return Option.match(summary, {
    onNone: () => messages,
    onSome: (text): ReadonlyArray<ModelMessage> => [{ _tag: 'RunNote', text }, ...messages],
  })
}

export const submittedInput = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) =>
  events.find(
    (event): event is Extract<ThreadEvent, { _tag: 'InputQueued' | 'QuestionAnswered' }> =>
      (event._tag === 'InputQueued' || event._tag === 'QuestionAnswered') &&
      event.inputId === inputId,
  )

export const isQueuedInput = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) =>
  events.findLast(
    (event) =>
      (event._tag === 'InputQueued' ||
        event._tag === 'InputAccepted' ||
        event._tag === 'InputWithdrawn') &&
      event.inputId === inputId,
  )?._tag === 'InputQueued'

export const pendingInput = (events: ReadonlyArray<ThreadEvent>): ReadonlyArray<PendingInput> => {
  const queued = new Map<PendingInput['inputId'], PendingInput>()
  let accountChange = 0

  for (const event of events) {
    if (event._tag === 'ProviderAccountChanged') {
      accountChange = event.sequence
    }

    if (event._tag === 'InputQueued') {
      queued.set(event.inputId, event)
    }

    if (event._tag === 'InputAccepted' || event._tag === 'InputWithdrawn') {
      queued.delete(event.inputId)
    }
  }

  const pending = [...queued.values()]

  return pending.some(({ sequence }) => sequence > accountChange) ? pending : []
}

export const projectAttachmentWithholdings = (events: ReadonlyArray<ThreadEvent>) => {
  const pending = new Map<InputId, ReadonlyArray<string>>()
  const accepted: Array<{ readonly sequence: number; readonly names: ReadonlyArray<string> }> = []
  const withheld = new Map<number, ReadonlyArray<string>>()

  for (const event of events) {
    if (event._tag === 'InputQueued' && event.attachments.length > 0) {
      pending.set(
        event.inputId,
        event.attachments.map(({ name }) => name),
      )
    }

    if (event._tag === 'InputAccepted') {
      const names = pending.get(event.inputId)

      if (names) {
        accepted.push({ sequence: event.sequence, names })

        pending.delete(event.inputId)
      }
    }

    if (event._tag === 'AttachmentsWithheld') {
      const next = accepted.findIndex(({ sequence }) => sequence > event.through)
      const skipped = accepted.splice(0, next < 0 ? accepted.length : next)

      withheld.set(event.sequence, [...new Set(skipped.flatMap(({ names }) => names))])
    }
  }

  return withheld
}

const parkedCalls = (events: ReadonlyArray<ThreadEvent>) => {
  const question = projectPendingQuestion(events)

  return new Set(
    [...(question ? [question] : []), ...projectPendingCalls(events)].map(({ runId, toolCallId }) =>
      callKey(runId, toolCallId),
    ),
  )
}

export const recoveryEvents = (events: ReadonlyArray<ThreadEvent>): ReadonlyArray<FinishedCall> => {
  const calls = toolProgress(events)
  const parked = parkedCalls(events)
  const recovered: Array<FinishedCall> = []

  for (const event of events) {
    if (event._tag !== 'ItemCompleted' || event.item._tag !== 'ToolCall') {
      continue
    }

    const {
      runId,
      item: { toolCallId },
    } = event

    const key = callKey(runId, toolCallId)
    const call = calls.get(key)

    if (call?._tag === 'ToolCallFinished' || parked.has(key)) {
      continue
    }

    recovered.push({
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: call ? { _tag: 'InterruptedByRestart' } : { _tag: 'NotRunAfterRestart' },
    })
  }

  return recovered.concat(
    Array.from(calls.values()).flatMap((event): ReadonlyArray<FinishedCall> => {
      if (event._tag !== 'ToolCallStarted' || !event.nested) {
        return []
      }

      const { cellId, line } = event.nested

      return [
        {
          _tag: 'ToolCallFinished',
          runId: event.runId,
          toolCallId: event.toolCallId,
          nested: { cellId, line },
          outcome: { _tag: 'InterruptedByRestart' },
        },
      ]
    }),
  )
}

export const recoverCells = (
  events: ReadonlyArray<ThreadEvent>,
): ReadonlyArray<ThreadEventData> => {
  const lost = new Map(Array.from(liveCells(events), ([cellId, { runId }]) => [cellId, runId]))

  for (const [cellId, { runId, ended }] of uncollectedCells(events)) {
    if (ended) {
      lost.set(cellId, runId)
    }
  }

  return Array.from(lost, ([cellId, runId]) => ({
    _tag: 'CellEnded',
    cellId,
    runId,
    status: 'InterruptedByRestart',
  }))
}

export const withAcceptedInput = (
  history: ReadonlyArray<ThreadEvent>,
  input: ReadonlyArray<PendingInput>,
  runId: RunId,
): ReadonlyArray<ThreadEvent> => {
  const next = (history.at(-1)?.sequence ?? 0) + 1

  return [
    ...history,
    ...input.map(({ inputId }, index): ThreadEvent => ({
      _tag: 'InputAccepted',
      inputId,
      runId,
      sequence: next + index,
      recordedAt: null,
    })),
  ]
}

export const restartedCells = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  new Set(
    events.flatMap((event) =>
      event._tag === 'CellEnded' && event.runId === runId && event.status === 'InterruptedByRestart'
        ? [event.cellId]
        : [],
    ),
  )

export const activeRun = (events: ReadonlyArray<ThreadEvent>): Option.Option<RunId> =>
  Option.fromUndefinedOr(projectThreadRun(events).runId)

export const runAccount = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
): Option.Option<string> => Option.fromUndefinedOr(runBindings(events, runId).at(-1))

export const runBindings = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  events.flatMap((event) =>
    event._tag === 'ProviderAccountBound' && event.runId === runId ? [event.account] : [],
  )

export const requiredAccount = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const accepted = new Set(
    events.flatMap((event) =>
      event._tag === 'InputAccepted' && event.runId === runId ? [event.inputId] : [],
    ),
  )

  return events.find(
    (event): event is Extract<ThreadEvent, { _tag: 'InputQueued' }> & { account: string } =>
      event._tag === 'InputQueued' && accepted.has(event.inputId) && event.account !== undefined,
  )?.account
}

export const replayDecision = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
): ResponseDecision => {
  const last = events.findLast(
    (event) =>
      'runId' in event &&
      event.runId === runId &&
      (event._tag === 'ResponseEnded' ||
        event._tag === 'InputAccepted' ||
        event._tag === 'ItemCompleted' ||
        event._tag === 'ResponseRetryScheduled' ||
        (event._tag === 'RunPaused' && event.reason !== 'ThreadStoreFailed')),
  )

  return last?._tag === 'ResponseEnded' ? (last.decision ?? 'Continue') : 'Continue'
}
