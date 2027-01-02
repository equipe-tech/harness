import type { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type {
  ResponseDecision,
  ThreadEvent,
  ThreadEventData,
  ThreadOrigin,
} from '@harness/contracts/thread-event'
import type { TurnItem } from '@harness/contracts/turn-item'
import { HashMap, Option } from 'effect'

import { recoveredCalls } from './call-recovery.ts'
import { callKey, cellInventory } from './cell-collection.ts'
import { contextProjection } from './context-prefix.ts'
import { appendHistory, operationalState } from './history-lineage.ts'
import { detachMessageBatches, joinedMessages } from './message-batches.ts'
import { commandDraft } from './operational-state.ts'
import type { OperationalState } from './operational-state.ts'
import { inQueueOrder, isQueuedMessage, nextQueueHold } from './queued-messages.ts'
import {
  projectPendingCalls,
  projectPendingQuestion,
  projectThreadRun,
  waitsForRun,
} from './thread-status.ts'
import { toolProgress } from './tool-history.ts'
import type { ModelToolResult } from './tool-history.ts'

export { modelContext } from './model-context.ts'

export { requestMessageBatches } from './message-batches.ts'

export { projectAttachmentWithholdings } from './request-attachments.ts'

export type PendingInput = Extract<ThreadEvent, { _tag: 'InputQueued' }>

export type ResponseItem = Extract<TurnItem, { _tag: 'AssistantText' | 'Reasoning' | 'ToolCall' }>

export type ModelMessage =
  | Extract<TurnItem, { _tag: 'UserMessage' }>
  | (Extract<TurnItem, { _tag: 'ToolResult' }> &
      ModelToolResult &
      Pick<Extract<ResponseItem, { _tag: 'ToolCall' }>, 'format'>)
  | {
      readonly _tag: 'RunNote'
      readonly text: string
      readonly memory?: true
      readonly origin?: ThreadOrigin
    }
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

export type ModelContext = {
  readonly omitRecallGuidance?: true
  readonly summary: Option.Option<string>
  readonly held: ReadonlyArray<HistoryEntry>
  readonly tail: ReadonlyArray<HistoryEntry>
}

type FinishedCall = Extract<ThreadEventData, { _tag: 'ToolCallFinished' }>

export const entryMessages = (entry: HistoryEntry): ReadonlyArray<ModelMessage> =>
  entry._tag === 'Response' ? [entry.response, ...entry.results] : [entry.message]

const collectMessages = ({ summary, held, tail }: ModelContext): ReadonlyArray<ModelMessage> => {
  const messages: Array<ModelMessage> = []

  if (Option.isSome(summary)) {
    messages.push({ _tag: 'RunNote', text: summary.value })
  }

  for (const entries of [held, tail]) {
    for (const entry of entries) {
      for (const message of entryMessages(entry)) {
        messages.push(message)
      }
    }
  }

  return messages
}

export const contextMessages = contextProjection(
  collectMessages,
  joinedMessages,
  detachMessageBatches,
)

export const submittedInput = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) => {
  const state = operationalState(events)

  if (state) {
    return Option.getOrUndefined(HashMap.get(state.submissions, inputId))
  }

  return events.find(
    (event): event is Extract<ThreadEvent, { _tag: 'InputQueued' | 'QuestionAnswered' }> =>
      (event._tag === 'InputQueued' || event._tag === 'QuestionAnswered') &&
      event.inputId === inputId,
  )
}

export const isQueuedInput = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) =>
  operationalState(events)?.queued.has(inputId) ??
  events.findLast(
    (event) =>
      (event._tag === 'InputQueued' ||
        event._tag === 'InputAccepted' ||
        event._tag === 'InputWithdrawn') &&
      event.inputId === inputId,
  )?._tag === 'InputQueued'

const queuedInput = (events: ReadonlyArray<ThreadEvent>) => {
  const state = operationalState(events)

  if (state !== undefined) {
    return state
  }

  const queued = new Map<PendingInput['inputId'], PendingInput>()
  let accountChange = 0
  let queueHeld = false
  let runOpen = false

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

    queueHeld = nextQueueHold(queueHeld, event, queued, runOpen)

    if (event._tag === 'RunEnded' || event._tag === 'RunCancelled') {
      runOpen = false
    } else if (event._tag === 'InputAccepted') {
      runOpen = true
    }
  }

  return { queued, accountChange, queueHeld }
}

export const queuedMessages = (events: ReadonlyArray<ThreadEvent>) =>
  inQueueOrder(queuedInput(events).queued.values())

export const isQueueHeld = (events: ReadonlyArray<ThreadEvent>) => queuedInput(events).queueHeld

const deliverable = ({ queued, queueHeld }: ReturnType<typeof queuedInput>) =>
  queueHeld
    ? Array.from(queued.values()).filter((input) => !isQueuedMessage(input))
    : Array.from(queued.values())

export const queuedInputs = (events: ReadonlyArray<ThreadEvent>): ReadonlyArray<PendingInput> =>
  deliverable(queuedInput(events))

export const waitsForNewInput = (events: ReadonlyArray<ThreadEvent>) =>
  events.findLast(
    (event) => event._tag === 'InputQueued' || event._tag === 'ProviderAccountChanged',
  )?._tag === 'ProviderAccountChanged'

export const hasQueuedUserInput = (events: ReadonlyArray<ThreadEvent>) =>
  queuedInputs(events).some((entry) => !entry.origin)

export const pendingInput = (events: ReadonlyArray<ThreadEvent>): ReadonlyArray<PendingInput> => {
  const state = queuedInput(events)
  const pending = deliverable(state)

  return pending.some((input) => isQueuedMessage(input) || input.sequence > state.accountChange)
    ? pending
    : []
}

export type RunAdmission = 'NonAgent' | { readonly agent: ReadonlyArray<InputId> }

const firstUserInput = (
  events: ReadonlyArray<ThreadEvent>,
  pending: ReadonlyArray<PendingInput>,
) => {
  const own = pending.filter((entry) => !entry.origin)
  const next = own.find((entry) => !isQueuedMessage(entry))
  const message = inQueueOrder(own)[0]

  if (!next || !message || own.some(({ delivery }) => delivery === 'Interrupt')) {
    return next ?? message
  }

  const requested = submittedInput(events, message.queue.item) ?? message

  return next.sequence < requested.sequence ? next : message
}

export const initialRunInput = (events: ReadonlyArray<ThreadEvent>, admission?: RunAdmission) => {
  if (typeof admission === 'object') {
    const queued = queuedInputs(events)

    return waitsForNewInput(events) || queued.some((entry) => !entry.origin)
      ? []
      : queued.filter(({ inputId }) => admission.agent.includes(inputId))
  }

  const pending = pendingInput(events)

  const first = firstUserInput(events, pending)

  if (!first) {
    return admission ? [] : pending.slice(0, 1)
  }

  return pending.filter(
    (entry) => entry === first || (!entry.origin && entry.delivery === 'Interrupt'),
  )
}

export const openCommandSessions = (events: ReadonlyArray<ThreadEvent>) => {
  const state = operationalState(events)

  if (state) {
    return new Map(state.commands)
  }

  const open = commandDraft()

  for (const event of events) {
    open.advance(event)
  }

  return open.write()
}

const parkedCalls = (events: ReadonlyArray<ThreadEvent>) => {
  const { runId } = projectThreadRun(events)
  const question = projectPendingQuestion(events, runId)

  return new Set(
    [
      ...(question ? [question] : []),
      ...projectPendingCalls(events, runId),
      ...waitsForRun(events, runId),
    ].map(({ runId, toolCallId }) => callKey(runId, toolCallId)),
  )
}

export const recoveryEvents = (events: ReadonlyArray<ThreadEvent>): ReadonlyArray<FinishedCall> => {
  const calls = operationalState(events)?.calls
  const parked = parkedCalls(events)

  return calls === undefined || calls.irregular
    ? scannedRecovery(events, parked)
    : recoveredCalls(calls, parked)
}

const scannedRecovery = (
  events: ReadonlyArray<ThreadEvent>,
  parked: ReadonlySet<string>,
): ReadonlyArray<FinishedCall> => {
  const calls = toolProgress(events)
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
  const book = operationalState(events)?.cells

  const { running, uncollected } =
    book === undefined ? cellInventory(events) : { running: book.running, uncollected: book.cells }

  const recovered = Array.from(
    running.values(),
    ({ cellId, runId, replayOf }): ThreadEventData => ({
      _tag: 'CellEnded',
      cellId,
      runId,
      status: 'InterruptedByRestart',
      ...(replayOf && { replayOf }),
    }),
  )

  for (const [cellId, { runId, ended, replayOf }] of uncollected) {
    if (ended) {
      recovered.push({
        _tag: 'CellOutputLost',
        cellId,
        runId,
        status: ended,
        ...(replayOf && { replayOf }),
      })
    }
  }

  return recovered
}

export const withAcceptedInput = (
  history: ReadonlyArray<ThreadEvent>,
  input: ReadonlyArray<PendingInput>,
  runId: RunId,
): ReadonlyArray<ThreadEvent> => {
  if (input.length === 0) {
    return history
  }

  const next = (history.at(-1)?.sequence ?? 0) + 1

  return appendHistory(
    history,
    input.map(({ inputId }, index): ThreadEvent => ({
      _tag: 'InputAccepted',
      inputId,
      runId,
      sequence: next + index,
      recordedAt: null,
    })),
  )
}

export const activeRun = (events: ReadonlyArray<ThreadEvent>): Option.Option<RunId> =>
  Option.fromUndefinedOr(projectThreadRun(events).runId)

export const runAccount = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
): Option.Option<string> => Option.fromUndefinedOr(runBindings(events, runId).at(-1))

export const runBindings = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const state = operationalState(events)

  return state === undefined
    ? scannedBindings(events, runId)
    : Option.getOrElse(HashMap.get(state.bindings, runId), (): ReadonlyArray<string> => [])
}

const scannedBindings = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  events.flatMap((event) =>
    event._tag === 'ProviderAccountBound' && event.runId === runId ? [event.account] : [],
  )

const knownAccount = (state: OperationalState, runId: RunId) => {
  let required: { readonly index: number; readonly account: string } | undefined

  for (const { event } of Option.getOrElse(HashMap.get(state.accepted, runId), () => [])) {
    const queued = Option.getOrUndefined(HashMap.get(state.queuedAccounts, event.inputId))

    if (queued !== undefined && (required === undefined || queued.index < required.index)) {
      required = queued
    }
  }

  return required?.account
}

export const requiredAccount = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const state = operationalState(events)

  return state === undefined ? scannedAccount(events, runId) : knownAccount(state, runId)
}

const scannedAccount = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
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
