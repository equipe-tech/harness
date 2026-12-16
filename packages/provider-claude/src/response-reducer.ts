import { responseTiming } from '@harness/agent-loop/model-provider'
import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import type { ResponseItem } from '@harness/agent-loop/thread-projections'
import { ToolCallId } from '@harness/contracts/ids'
import { ResponseReasonCode } from '@harness/contracts/thread-event'
import type { ModelUsage, ResponseOutcome } from '@harness/contracts/thread-event'
import { Option, Schema } from 'effect'

import { decodeToolArguments } from './cli-protocol.ts'
import type { ApiEvent, CliResult, WireUsage } from './cli-protocol.ts'

type Draft =
  | { readonly _tag: 'AssistantText'; readonly text: string }
  | { readonly _tag: 'Reasoning'; readonly text: string; readonly signature: string }
  | {
      readonly _tag: 'ToolCall'
      readonly toolCallId: ToolCallId
      readonly name: string
      readonly initial: Extract<ResponseItem, { _tag: 'ToolCall' }>['arguments']
      readonly json: string
    }

export type ResponseEnd = Extract<ProviderEvent, { _tag: 'ResponseEnded' }>

type ResponseState = {
  readonly startedAt: bigint
  readonly firstDeltaAt?: bigint
  readonly model: string | undefined
  readonly drafts: ReadonlyMap<number, Draft>
  readonly outcome?: ResponseOutcome
  readonly usage: ModelUsage
}

type Transition = {
  readonly state: ResponseState
  readonly event?: Extract<ProviderEvent, { _tag: 'TextDelta' | 'ItemClosed' | 'ResponseEnded' }>
  readonly invalid?: true
  readonly cut?: true
  readonly confirms?: true
}

const noUsage: ModelUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

const readOneHourWrite = (usage: WireUsage | null | undefined, previous: ModelUsage) => {
  const cacheWriteOneHour =
    usage?.cache_creation?.ephemeral_1h_input_tokens ?? previous.cacheWriteOneHour

  return cacheWriteOneHour === undefined ? {} : { cacheWriteOneHour }
}

export const readUsage = (usage: WireUsage | null | undefined, previous = noUsage): ModelUsage => ({
  input: usage?.input_tokens ?? previous.input,
  output: usage?.output_tokens ?? previous.output,
  cacheRead: usage?.cache_read_input_tokens ?? previous.cacheRead,
  cacheWrite: usage?.cache_creation_input_tokens ?? previous.cacheWrite,
  ...readOneHourWrite(usage, previous),
})

export const startResponse = (startedAt: bigint, model?: string): ResponseState => ({
  startedAt,
  model,
  drafts: new Map(),
  usage: noUsage,
})

const toolDraft = (block: NonNullable<ApiEvent['content_block']>): Draft | undefined => {
  if (!block.id || !block.name) {
    return undefined
  }

  return {
    _tag: 'ToolCall',
    toolCallId: ToolCallId.make(block.id),
    name: block.name,
    initial: block.input ?? {},
    json: '',
  }
}

const startBlock = (block: ApiEvent['content_block']): Draft | undefined => {
  switch (block?.type) {
    case 'text':
      return { _tag: 'AssistantText', text: block.text ?? '' }
    case 'thinking':
      return { _tag: 'Reasoning', text: block.thinking ?? '', signature: block.signature ?? '' }
    case 'tool_use':
      return toolDraft(block)
    default:
      return undefined
  }
}

const deltaField = {
  AssistantText: 'text',
  Reasoning: 'thinking',
  ToolCall: 'partial_json',
} as const

const applyDelta = (draft: Draft, content: string, signature?: string): Draft => {
  switch (draft._tag) {
    case 'AssistantText':
      return { ...draft, text: draft.text + content }
    case 'Reasoning':
      return {
        ...draft,
        text: draft.text + content,
        signature: draft.signature + (signature ?? ''),
      }
    case 'ToolCall':
      return { ...draft, json: draft.json + content }
  }
}

const closeBlock = (draft: Draft, model: string | undefined): Option.Option<ResponseItem> => {
  switch (draft._tag) {
    case 'AssistantText':
      return Option.some(draft)
    case 'Reasoning': {
      const item = { _tag: draft._tag, text: draft.text }

      return Option.some(
        draft.signature && model ? { ...item, signature: { model, value: draft.signature } } : item,
      )
    }
    case 'ToolCall': {
      const { toolCallId, name, json, initial } = draft
      const args = json ? decodeToolArguments(json) : Option.some(initial)

      return Option.map(args, (value) => ({ _tag: 'ToolCall', toolCallId, name, arguments: value }))
    }
  }
}

const textTransition = (
  state: ResponseState,
  draft: Draft,
  itemIndex: number,
  text?: string,
): Transition =>
  draft._tag === 'AssistantText' && text
    ? { state, event: { _tag: 'TextDelta', text, itemIndex } }
    : { state }

const openBlock = (state: ResponseState, event: ApiEvent, index: number): Transition => {
  const started = startBlock(event.content_block)

  if (!started) {
    return event.content_block?.type === 'tool_use'
      ? { state, invalid: true }
      : { state, confirms: true }
  }

  const drafts = new Map(state.drafts).set(index, started)

  const transition = textTransition(
    { ...state, drafts },
    started,
    index,
    started._tag === 'AssistantText' ? started.text : undefined,
  )

  return { ...transition, confirms: true }
}

const blockTransition = (state: ResponseState, event: ApiEvent, index: number): Transition => {
  if (event.type === 'content_block_start') {
    return openBlock(state, event, index)
  }

  const draft = state.drafts.get(index)

  if (!draft) {
    return { state }
  }

  const drafts = new Map(state.drafts)
  const next = { ...state, drafts }

  if (event.type === 'content_block_delta' && event.delta) {
    const content = event.delta[deltaField[draft._tag]] ?? ''

    drafts.set(index, applyDelta(draft, content, event.delta.signature))

    if (content) {
      next.firstDeltaAt ??= event.receivedAt
    }

    return textTransition(next, draft, index, content)
  }

  if (event.type === 'content_block_stop') {
    drafts.delete(index)

    const item = closeBlock(draft, state.model)

    return Option.isSome(item)
      ? { state: next, event: { _tag: 'ItemClosed', item: item.value, itemIndex: index } }
      : { state: next, invalid: true }
  }

  return { state }
}

const responseOutcome = (reason: string | null | undefined): ResponseOutcome => {
  switch (reason) {
    case 'end_turn':
      return { _tag: 'Completed' }
    case 'tool_use':
      return { _tag: 'ToolUse' }
    case 'max_tokens':
      return { _tag: 'OutputLimit' }
    case 'stop_sequence':
      return { _tag: 'StopSequence' }
    case 'pause_turn':
      return { _tag: 'Unfinished' }
    case 'refusal':
      return { _tag: 'Refusal' }
    default:
      return Schema.is(ResponseReasonCode)(reason)
        ? { _tag: 'Unknown', reason }
        : { _tag: 'Unknown' }
  }
}

const endResponse = (
  state: ResponseState,
  receivedAt: bigint,
  outcome: ResponseOutcome,
  usage = state.usage,
): ResponseEnd => ({
  _tag: 'ResponseEnded',
  outcome,
  usage,
  ...responseTiming(state.startedAt, state.firstDeltaAt, receivedAt),
})

export const endFromResult = (state: ResponseState, result: CliResult): ResponseEnd =>
  endResponse(
    state,
    result.receivedAt,
    state.outcome ?? responseOutcome(result.stop_reason),
    readUsage(result.usage),
  )

const messageDelta = (state: ResponseState, event: ApiEvent): Transition => {
  const reason = event.delta?.stop_reason

  const next = { ...state, usage: readUsage(event.usage, state.usage) }

  return reason
    ? { state: { ...next, outcome: responseOutcome(reason) }, confirms: true }
    : { state: next }
}

export const reduceEvent = (state: ResponseState, event: ApiEvent): Transition => {
  switch (event.type) {
    case 'message_start':
      return {
        state: {
          ...startResponse(state.startedAt, event.message?.model),
          usage: readUsage(event.message?.usage),
        },
      }
    case 'message_delta':
      return messageDelta(state, event)
    case 'message_stop':
      return state.outcome
        ? { state, event: endResponse(state, event.receivedAt, state.outcome) }
        : { state, cut: true }
    default:
      if (event.index !== undefined) {
        return blockTransition(state, event, event.index)
      }

      return event.content_block?.type === 'tool_use' ? { state, invalid: true } : { state }
  }
}
