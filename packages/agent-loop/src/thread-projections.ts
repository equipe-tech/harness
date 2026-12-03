import type { ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { TurnItem } from '@harness/contracts/turn-item'
import { Option } from 'effect'

export type PendingInput = Extract<ThreadEvent, { _tag: 'InputQueued' }>

export type ResponseItem = Extract<TurnItem, { _tag: 'AssistantText' | 'Reasoning' | 'ToolCall' }>

export type ModelMessage =
  | Extract<TurnItem, { _tag: 'UserMessage' | 'ToolResult' }>
  | { readonly _tag: 'RunNote'; readonly text: string }
  | {
      readonly _tag: 'ModelResponse'
      readonly responseId: ResponseId
      readonly items: ReadonlyArray<ResponseItem>
    }

type FinishedCall = Extract<ThreadEventData, { _tag: 'ToolCallFinished' }>

type CallProgress = Extract<ThreadEvent, { _tag: 'ToolCallStarted' | 'ToolCallFinished' }>

type ResponseDraft = {
  readonly _tag: 'ResponseDraft'
  readonly runId: RunId
  readonly responseId: ResponseId
  readonly items: Array<ResponseItem>
}

const callKey = (runId: RunId, toolCallId: ToolCallId) => JSON.stringify([runId, toolCallId])

const toolProgress = (events: ReadonlyArray<ThreadEvent>) => {
  const calls = new Map<string, CallProgress>()

  for (const event of events) {
    if (event._tag === 'ToolCallStarted' || event._tag === 'ToolCallFinished') {
      calls.set(callKey(event.runId, event.toolCallId), event)
    }
  }

  return calls
}

const responseMessages = (
  draft: ResponseDraft,
  calls: ReadonlyMap<string, CallProgress>,
): Array<ModelMessage> => {
  const messages: Array<ModelMessage> = [
    { _tag: 'ModelResponse', responseId: draft.responseId, items: draft.items },
  ]

  for (const item of draft.items) {
    if (item._tag !== 'ToolCall') {
      continue
    }

    const call = calls.get(callKey(draft.runId, item.toolCallId))

    if (call?._tag === 'ToolCallFinished') {
      messages.push({ _tag: 'ToolResult', toolCallId: item.toolCallId, outcome: call.outcome })
    }
  }

  return messages
}

export const modelHistory = (events: ReadonlyArray<ThreadEvent>): ReadonlyArray<ModelMessage> => {
  const inputs = new Map<PendingInput['inputId'], PendingInput>()
  const responses = new Map<ResponseId, ResponseDraft>()
  const history: Array<ModelMessage | ResponseDraft> = []

  for (const event of events) {
    if (event._tag === 'InputQueued') {
      inputs.set(event.inputId, event)
    }

    if (event._tag === 'InputAccepted') {
      const input = inputs.get(event.inputId)

      if (input) {
        history.push({ _tag: 'UserMessage', text: input.text })

        inputs.delete(event.inputId)
      }
    }

    if (event._tag === 'RunCancelled') {
      history.push({
        _tag: 'RunNote',
        text: 'The user cancelled the run. Tools may have partly run, and command sessions may still be running.',
      })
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
      const draft: ResponseDraft = { _tag: 'ResponseDraft', runId, responseId, items: [item] }

      responses.set(responseId, draft)

      history.push(draft)
    }
  }

  const calls = toolProgress(events)

  return history.flatMap((entry) =>
    entry._tag === 'ResponseDraft' ? responseMessages(entry, calls) : [entry],
  )
}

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

    if (event._tag === 'InputAccepted') {
      queued.delete(event.inputId)
    }
  }

  const pending = [...queued.values()]

  return pending.some(({ sequence }) => sequence > accountChange) ? pending : []
}

export const recoveryEvents = (events: ReadonlyArray<ThreadEvent>): ReadonlyArray<FinishedCall> => {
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

    const call = calls.get(callKey(runId, toolCallId))

    if (call?._tag === 'ToolCallFinished') {
      continue
    }

    recovered.push({
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: call ? { _tag: 'InterruptedByRestart' } : { _tag: 'NotRunAfterRestart' },
    })
  }

  return recovered
}

export const activeRun = (events: ReadonlyArray<ThreadEvent>): Option.Option<RunId> => {
  const last = events.findLast(
    (event) =>
      event._tag === 'InputAccepted' || event._tag === 'RunCancelled' || event._tag === 'RunEnded',
  )

  return last?._tag === 'InputAccepted' ? Option.some(last.runId) : Option.none()
}

export const runAccount = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
): Option.Option<string> =>
  Option.fromUndefinedOr(
    events.find(
      (event): event is Extract<ThreadEvent, { _tag: 'ProviderAccountBound' }> =>
        event._tag === 'ProviderAccountBound' && event.runId === runId,
    )?.account,
  )

export type NextStep =
  | { readonly _tag: 'Continue'; readonly input: ReadonlyArray<PendingInput> }
  | { readonly _tag: 'FollowUp'; readonly input: PendingInput }
  | { readonly _tag: 'End' }

export const nextStep = ({
  toolsRan,
  unfinished,
  pending,
}: {
  readonly toolsRan: boolean
  readonly unfinished: boolean
  readonly pending: ReadonlyArray<PendingInput>
}): NextStep => {
  const interrupts = pending.filter(({ delivery }) => delivery === 'Interrupt')

  if (toolsRan || unfinished || interrupts.length > 0) {
    return { _tag: 'Continue', input: interrupts }
  }

  const [followUp] = pending

  return followUp ? { _tag: 'FollowUp', input: followUp } : { _tag: 'End' }
}
