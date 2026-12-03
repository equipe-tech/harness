import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ResponseItem } from '@harness/agent-loop/thread-projections'
import type { ToolCallId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { processFailed } from './claude-process.ts'
import type { ClaudeProcess } from './claude-process.ts'
import type { ControlRequest } from './cli-protocol.ts'
import { mcpName, mcpPrefix, respondToControl, toolReply, toolResult } from './mcp-inband.ts'
import type { McpCall } from './mcp-inband.ts'
import type { ToolResult } from './session-plan.ts'

type ToolCall = Extract<ResponseItem, { _tag: 'ToolCall' }>

type CallState =
  | { readonly _tag: 'Waiting' }
  | { readonly _tag: 'Claimed'; readonly call: McpCall }
  | { readonly _tag: 'Supplied'; readonly result: ToolResult }
  | { readonly _tag: 'Answered' }

type ExpectedCall = { readonly name: string; state: CallState }

export const makeExchange = (process: ClaudeProcess, tools: ModelRequest['tools']) => {
  const names = new Map(tools.map(({ name }) => [mcpPrefix + mcpName(name), name]))
  const calls = new Map<ToolCallId, ExpectedCall>()

  const register = (item: ToolCall) => {
    const name = names.get(item.name)

    if (name === undefined || calls.has(item.toolCallId)) {
      return undefined
    }

    calls.set(item.toolCallId, { name: mcpName(name), state: { _tag: 'Waiting' } })

    return { ...item, name }
  }

  const lookup = (name: string, id: string | undefined): ExpectedCall | undefined => {
    const matching = [...calls].filter(
      ([key, call]) => call.name === name && (id === undefined || key === id),
    )

    return matching.length === 1 ? matching[0]?.[1] : undefined
  }

  const answer = (entry: ExpectedCall, claim: McpCall, result: ToolResult) => {
    const { text, isError } = toolResult(result.outcome)

    entry.state = { _tag: 'Answered' }

    return process.write(toolReply(claim, text, isError))
  }

  const claim = Effect.fnUntraced(function* (action: McpCall) {
    const entry = lookup(action.name, action.toolUseId)

    if (!entry || entry.state._tag === 'Claimed' || entry.state._tag === 'Answered') {
      yield* process.write(toolReply(action, 'No matching streamed tool call.', true))

      return yield* processFailed
    }

    if (entry.state._tag === 'Supplied') {
      yield* answer(entry, action, entry.state.result)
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

    if (
      action._tag === 'Cancel' &&
      [...calls.values()].some(
        ({ state }) => state._tag === 'Claimed' && state.call.id === action.id,
      )
    ) {
      return yield* processFailed
    }

    return false
  })

  const supply = Effect.fnUntraced(function* (results: ReadonlyArray<ToolResult>) {
    for (const result of results) {
      const entry = calls.get(result.toolCallId)

      if (!entry) {
        return yield* processFailed
      }

      if (entry.state._tag === 'Claimed') {
        yield* answer(entry, entry.state.call, result)
      } else {
        entry.state = { _tag: 'Supplied', result }
      }
    }
  })

  return {
    register,
    control,
    supply,
    ids: () => new Set(calls.keys()),
    allAnswered: () => [...calls.values()].every(({ state }) => state._tag === 'Answered'),
  }
}

export type ToolExchange = ReturnType<typeof makeExchange>
