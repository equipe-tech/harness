import { toolResult } from '@harness/agent-loop/event-text'
import type { ProviderError, RequestImages } from '@harness/agent-loop/model-provider'
import type { ResponseItem } from '@harness/agent-loop/thread-projections'
import type { ToolCallId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { writeForResponse } from './claude-process.ts'
import type { ClaudeProcess } from './claude-process.ts'
import { invalidResponse } from './cli-protocol.ts'
import type { ControlRequest } from './cli-protocol.ts'
import { mcpPrefix, respondToControl, toolReply } from './mcp-inband.ts'
import type { McpCall, ToolAliases } from './mcp-inband.ts'
import type { ToolResult } from './session-plan.ts'

type ToolCall = Extract<ResponseItem, { _tag: 'ToolCall' }>

type Supply = {
  readonly images: RequestImages
  readonly checkDispatch: Effect.Effect<void, ProviderError>
}

type CallState =
  | { readonly _tag: 'Waiting' }
  | { readonly _tag: 'Claimed'; readonly call: McpCall }
  | { readonly _tag: 'Supplied'; readonly result: ToolResult; readonly supply: Supply }
  | { readonly _tag: 'Answered' }

type ExpectedCall = {
  readonly name: string | undefined
  readonly advertised: boolean
  state: CallState
}

export const makeExchange = (process: ClaudeProcess, tools: ToolAliases) => {
  const registered = new Set(Array.from(tools.values(), ({ name }) => name))
  const calls = new Map<ToolCallId, ExpectedCall>()
  let lastReplyAt: bigint | undefined

  const register = (item: ToolCall) => {
    if (calls.has(item.toolCallId)) {
      return undefined
    }

    const wireName = item.name.startsWith(mcpPrefix) ? item.name.slice(mcpPrefix.length) : undefined

    const known = wireName === undefined ? undefined : tools.get(wireName)?.name

    calls.set(item.toolCallId, {
      name: wireName,
      advertised: known !== undefined,
      state: { _tag: 'Waiting' },
    })

    if (known !== undefined) {
      return { ...item, name: known }
    }

    let unknown = wireName || item.name

    while (registered.has(unknown)) {
      unknown = mcpPrefix + unknown
    }

    return { ...item, name: unknown }
  }

  const lookup = (name: string, id: string | undefined): ExpectedCall | undefined => {
    const matching = [...calls].filter(
      ([key, call]) => call.name === name && (id === undefined || key === id),
    )

    return matching.length === 1 ? matching[0]?.[1] : undefined
  }

  const answer = Effect.fnUntraced(function* (
    entry: ExpectedCall,
    claim: McpCall,
    result: ToolResult,
    { images, checkDispatch }: Supply,
  ) {
    const { text, isError } = toolResult(result.outcome)

    const blocks = result.attachments?.map((image) => ({
      mimeType: image.mediaType,
      data: images(image),
    }))

    yield* checkDispatch

    lastReplyAt = yield* writeForResponse(process, toolReply(claim, text, isError, blocks))

    entry.state = { _tag: 'Answered' }
  })

  const claim = Effect.fnUntraced(function* (action: McpCall) {
    const entry = lookup(action.name, action.toolUseId)

    if (!entry || entry.state._tag === 'Claimed' || entry.state._tag === 'Answered') {
      yield* process.write(toolReply(action, 'No matching streamed tool call.', true))

      return yield* invalidResponse(
        'Claude MCP tools/call did not match a unique streamed tool call.',
      )
    }

    if (entry.state._tag === 'Supplied') {
      yield* answer(entry, action, entry.state.result, entry.state.supply)
    } else {
      entry.state = { _tag: 'Claimed', call: action }
    }

    return true
  })

  const control = Effect.fnUntraced(function* (message: ControlRequest) {
    const action = respondToControl(message, tools, (name, id) => lookup(name, id) !== undefined)

    if (action._tag === 'Call') {
      return yield* claim(action)
    }

    yield* process.write(action.line)

    if (action._tag === 'Malformed') {
      return yield* invalidResponse('Malformed Claude CLI MCP tools/call.')
    }

    if (
      action._tag === 'Cancel' &&
      [...calls.values()].some(
        ({ state }) => state._tag === 'Claimed' && state.call.id === action.id,
      )
    ) {
      return yield* invalidResponse('Claude cancelled a held MCP tool call.')
    }

    return false
  })

  const supply = Effect.fnUntraced(function* (results: ReadonlyArray<ToolResult>, supply: Supply) {
    for (const result of results) {
      const entry = calls.get(result.toolCallId)

      if (!entry) {
        return yield* invalidResponse('A tool result did not match a streamed Claude tool call.')
      }

      if (entry.state._tag === 'Claimed') {
        yield* answer(entry, entry.state.call, result, supply)
      } else {
        entry.state = { _tag: 'Supplied', result, supply }
      }
    }
  })

  return {
    register,
    control,
    supply,
    ids: () => new Set(calls.keys()),
    requiresHandoff: () => [...calls.values()].some(({ advertised }) => advertised),
    answeredAt: () =>
      [...calls.values()].every(
        ({ advertised, state }) =>
          state._tag === 'Answered' || (!advertised && state._tag !== 'Claimed'),
      )
        ? lastReplyAt
        : undefined,
  }
}

export type ToolExchange = ReturnType<typeof makeExchange>
