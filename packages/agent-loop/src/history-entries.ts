import type { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import { callKey } from './cell-collection.ts'
import { agentInputLabel } from './event-text.ts'
import { continuationNote, retainedSessions, runNote } from './run-notes.ts'
import type { RetainedSessions } from './run-notes.ts'
import type {
  HistoryEntry,
  ModelMessage,
  PendingInput,
  ResponseItem,
} from './thread-projections.ts'
import type { ModelToolHistory } from './tool-history.ts'

type MessageEntry = Extract<HistoryEntry, { _tag: 'Message' }>

type ResponseDraft = {
  readonly _tag: 'ResponseDraft'
  readonly sequence: number
  readonly runId: RunId
  readonly responseId: ResponseId
  readonly items: Array<ResponseItem>
}

export type DraftEntry = MessageEntry | ResponseDraft

type ResponseEvent = Extract<ThreadEvent, { _tag: 'ItemCompleted' }> & {
  readonly item: ResponseItem
}

type WindowState = {
  readonly events: ReadonlyArray<ThreadEvent>
  readonly start: number
  readonly notice: ModelToolHistory['notice']
  readonly inputs: Map<InputId, PendingInput | undefined>
  readonly responses: Map<ResponseId, ResponseDraft>
  readonly entries: Array<DraftEntry>
  sessions: RetainedSessions | undefined
}

const noSessions: RetainedSessions = new Map()

export const isResponseEvent = (event: ThreadEvent | undefined): event is ResponseEvent =>
  event?._tag === 'ItemCompleted' &&
  event.item._tag !== 'UserMessage' &&
  event.item._tag !== 'ToolResult'

const inputMessage = (input: PendingInput): MessageEntry['message'] => {
  const { origin } = input

  if (origin?.invitation && input.background) {
    return { _tag: 'RunNote', origin, text: continuationNote(input) }
  }

  if (origin) {
    return { _tag: 'RunNote', origin, text: `${agentInputLabel(origin)}:\n${input.text}` }
  }

  return input.continuation
    ? { _tag: 'RunNote', text: continuationNote(input) }
    : {
        _tag: 'UserMessage',
        text: input.text,
        attachments: input.attachments,
        mentions: input.mentions,
      }
}

const messageEntry = (
  event: ThreadEvent,
  runId: RunId,
  message: MessageEntry['message'],
): MessageEntry => ({ _tag: 'Message', sequence: event.sequence, runId, message })

const queuedInput = (events: ReadonlyArray<ThreadEvent>, before: number, inputId: InputId) => {
  for (let index = before - 1; index >= 0; index -= 1) {
    const event = events[index]

    if (
      (event?._tag === 'InputQueued' || event?._tag === 'InputAccepted') &&
      event.inputId === inputId
    ) {
      return event._tag === 'InputQueued' ? event : undefined
    }
  }

  return undefined
}

const acceptInput = (
  state: WindowState,
  event: Extract<ThreadEvent, { _tag: 'InputAccepted' }>,
) => {
  const { inputId } = event

  const input = state.inputs.has(inputId)
    ? state.inputs.get(inputId)
    : queuedInput(state.events, state.start, inputId)

  state.inputs.set(inputId, undefined)

  if (input) {
    state.entries.push(messageEntry(event, event.runId, inputMessage(input)))
  }
}

const addItem = (state: WindowState, event: ResponseEvent) => {
  const { item, responseId, runId, sequence } = event
  const response = state.responses.get(responseId)

  if (response) {
    response.items.push(item)

    return
  }

  const draft: ResponseDraft = { _tag: 'ResponseDraft', sequence, runId, responseId, items: [item] }

  state.responses.set(responseId, draft)

  state.entries.push(draft)
}

const sessionsOf = (state: WindowState) => (state.sessions ??= retainedSessions(state.events))

const projectedNote = (state: WindowState, event: ThreadEvent) => {
  if (
    event._tag === 'ToolCallFinished' &&
    !event.nested &&
    event.outcome._tag === 'InterruptedByRestart'
  ) {
    const recorded = state.events.filter(
      (candidate) =>
        candidate._tag === 'ThreadRequested' &&
        candidate.runId === event.runId &&
        candidate.toolCallId === event.toolCallId &&
        candidate.sequence < event.sequence,
    )

    const text = recorded.map((entry) => runNote(entry, noSessions)?.message.text).join('\n')

    return text ? { runId: event.runId, message: { _tag: 'RunNote', text } as const } : undefined
  }

  return runNote(event, event._tag === 'RunCancelled' ? sessionsOf(state) : noSessions)
}

const addNote = (state: WindowState, event: ThreadEvent) => {
  const { notice } = state

  const note =
    event._tag === 'ToolCallFinished' && event.sequence === notice?.sequence
      ? { runId: event.runId, message: { _tag: 'RunNote', text: notice.text } as const }
      : projectedNote(state, event)

  if (note) {
    state.entries.push(messageEntry(event, note.runId, note.message))
  }
}

const addEvent = (state: WindowState, event: ThreadEvent) => {
  if (event._tag === 'InputQueued') {
    state.inputs.set(event.inputId, event)
  } else if (event._tag === 'InputAccepted') {
    acceptInput(state, event)
  } else if (isResponseEvent(event)) {
    addItem(state, event)
  } else if (event._tag !== 'ItemCompleted' && event._tag !== 'ThreadRequested') {
    addNote(state, event)
  }
}

export const windowEntries = (
  events: ReadonlyArray<ThreadEvent>,
  start: number,
  notice: ModelToolHistory['notice'],
) => {
  const state: WindowState = {
    events,
    start,
    notice,
    inputs: new Map(),
    responses: new Map(),
    entries: [],
    sessions: undefined,
  }

  for (let index = start; index < events.length; index += 1) {
    const event = events[index]

    if (event !== undefined) {
      addEvent(state, event)
    }
  }

  return { entries: state.entries, responses: state.responses }
}

const earlierResponses = (
  events: ReadonlyArray<ThreadEvent>,
  start: number,
  later: ReadonlyMap<ResponseId, ResponseDraft>,
  owners: ReadonlySet<ToolCallId>,
) => {
  const ids = new Set<ResponseId>()

  for (let index = 0; index < start; index += 1) {
    const event = events[index]

    if (
      isResponseEvent(event) &&
      (later.has(event.responseId) ||
        (event.item._tag === 'ToolCall' && owners.has(event.item.toolCallId)))
    ) {
      ids.add(event.responseId)
    }
  }

  return ids
}

export const earlierDrafts = (
  events: ReadonlyArray<ThreadEvent>,
  start: number,
  later: ReadonlyMap<ResponseId, ResponseDraft>,
  owners: ReadonlySet<ToolCallId>,
) => {
  const ids = earlierResponses(events, start, later, owners)
  const drafts = new Map<ResponseId, { readonly index: number; readonly draft: ResponseDraft }>()

  for (let index = 0; ids.size > 0 && index < start; index += 1) {
    const event = events[index]

    if (!isResponseEvent(event) || !ids.has(event.responseId)) {
      continue
    }

    const { item, responseId, runId, sequence } = event
    const known = drafts.get(responseId)

    if (known) {
      known.draft.items.push(item)
    } else {
      drafts.set(responseId, {
        index,
        draft: { _tag: 'ResponseDraft', sequence, runId, responseId, items: [item] },
      })
    }
  }

  for (const { draft } of drafts.values()) {
    draft.items.push(...(later.get(draft.responseId)?.items ?? []))
  }

  return drafts
}

export const acceptedEntries = (
  events: ReadonlyArray<ThreadEvent>,
  accepted: ReadonlyArray<{
    readonly index: number
    readonly event: Extract<ThreadEvent, { _tag: 'InputAccepted' }>
  }>,
  start: number,
) =>
  accepted.flatMap(({ index, event }) => {
    const input = index < start ? queuedInput(events, index, event.inputId) : undefined

    return input ? [{ index, entry: messageEntry(event, event.runId, inputMessage(input)) }] : []
  })

export const draftCalls = (entries: ReadonlyArray<DraftEntry>) =>
  entries.flatMap((entry) =>
    entry._tag === 'ResponseDraft'
      ? entry.items.flatMap((item) =>
          item._tag === 'ToolCall' ? [{ runId: entry.runId, toolCallId: item.toolCallId }] : [],
        )
      : [],
  )

const responseEntry = (draft: ResponseDraft, tools: ModelToolHistory): HistoryEntry => {
  const results: Array<Extract<ModelMessage, { _tag: 'ToolResult' }>> = []

  for (const item of draft.items) {
    if (item._tag !== 'ToolCall') {
      continue
    }

    const result = tools.result(callKey(draft.runId, item.toolCallId))

    if (result) {
      const message = {
        _tag: 'ToolResult',
        toolCallId: item.toolCallId,
        ...result,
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

export const completeEntries = (
  entries: ReadonlyArray<DraftEntry>,
  tools: ModelToolHistory,
): ReadonlyArray<HistoryEntry> =>
  entries.map((entry) => (entry._tag === 'ResponseDraft' ? responseEntry(entry, tools) : entry))
