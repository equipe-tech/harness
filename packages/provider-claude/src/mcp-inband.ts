import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ToolDefinition } from '@harness/agent-loop/tool-registry'
import type { ImageMediaType } from '@harness/contracts/input-attachment'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Option } from 'effect'
import type { Schema } from 'effect'

import {
  controlErrorLine,
  controlResponseLine,
  decodeCancelledCall,
  decodeToolCall,
} from './cli-protocol.ts'
import type { ControlRequest, RpcId } from './cli-protocol.ts'

const mcpServer = 'custom-tools'
export const mcpPrefix = `mcp__${mcpServer}__`

export const mcpConfig = JSON.stringify({
  mcpServers: { [mcpServer]: { type: 'sdk', name: mcpServer } },
})

const mcpName = (name: string): string => {
  if (/^[a-zA-Z0-9_-]{1,45}$/.test(name)) {
    return name
  }

  const hash = new Bun.CryptoHasher('sha256').update(name).digest('hex').slice(0, 8)

  return `${name.replaceAll(/[^a-zA-Z0-9_-]/g, '_').slice(0, 36) || 'tool'}_${hash}`
}

export type ToolAliases = ReadonlyMap<string, ToolDefinition>

export const makeToolAliases = Effect.fnUntraced(function* (
  tools: ReadonlyArray<ToolDefinition>,
): Effect.fn.Return<ToolAliases, ProviderError> {
  const aliases = new Map<string, ToolDefinition>()

  for (const tool of tools) {
    const alias = mcpName(tool.name)
    const previous = aliases.get(alias)

    if (previous) {
      return yield* new ProviderError({
        reason: 'InvalidRequest',
        message: `Claude tools ${JSON.stringify(previous.name)} and ${JSON.stringify(tool.name)} share MCP alias ${JSON.stringify(alias)}.`,
      })
    }

    aliases.set(alias, tool)
  }

  return aliases
})

export const replayToolName = (aliases: ToolAliases, name: string) => {
  const alias = mcpName(name)
  const advertised = aliases.get(alias)

  return !advertised || advertised.name === name ? mcpPrefix + alias : undefined
}

type Address = { readonly requestId: string; readonly id: RpcId }

export type McpCall = Address & {
  readonly _tag: 'Call'
  readonly name: string
  readonly toolUseId: string | undefined
}

type McpAction =
  | { readonly _tag: 'Reply'; readonly line: string }
  | { readonly _tag: 'Cancel'; readonly id: RpcId; readonly line: string }
  | { readonly _tag: 'Malformed'; readonly line: string }
  | McpCall

const rpcReply = ({ requestId, id }: Address, result: Schema.Json) =>
  controlResponseLine(requestId, { mcp_response: { jsonrpc: '2.0', id, result } })

export const toolResult = (outcome: ToolOutcome) => {
  switch (outcome._tag) {
    case 'Completed':
      return {
        text:
          typeof outcome.content === 'string' ? outcome.content : JSON.stringify(outcome.content),
        isError: false,
      }
    case 'Failed':
      return { text: outcome.message, isError: true }
    case 'Cancelled':
      return { text: 'The tool call was cancelled.', isError: true }
    case 'NotRunAfterRestart':
      return { text: 'Restart stopped the tool before it ran.', isError: true }
    case 'InterruptedByRestart':
      return {
        text: 'Restart interrupted the tool. It may have partly run, and a command process may still be running.',
        isError: true,
      }
  }
}

export const toolReply = (
  address: Address,
  text: string,
  isError: boolean,
  images: ReadonlyArray<{ readonly mimeType: ImageMediaType; readonly data: string }> = [],
) => {
  const result = {
    content: [{ type: 'text', text }, ...images.map((image) => ({ type: 'image', ...image }))],
  }

  return rpcReply(address, isError ? { ...result, isError: true } : result)
}

const reply = (line: string): McpAction => ({ _tag: 'Reply', line })

const mcpControl = (
  control: ControlRequest & {
    readonly request: Extract<ControlRequest['request'], { subtype: 'mcp_message' }>
  },
  tools: ToolAliases,
): McpAction => {
  const {
    request_id: requestId,
    request: {
      server_name,
      message: { id, method, params },
    },
  } = control

  const ack = rpcReply({ requestId, id: 0 }, {})

  if (server_name !== mcpServer) {
    return reply(ack)
  }

  if (method === 'notifications/cancelled') {
    const cancelled = decodeCancelledCall(params)

    return Option.isSome(cancelled)
      ? { _tag: 'Cancel', id: cancelled.value.requestId, line: ack }
      : reply(ack)
  }

  if (id === undefined) {
    return method === 'tools/call'
      ? { _tag: 'Malformed', line: controlErrorLine(requestId, 'Missing tools/call ID.') }
      : reply(ack)
  }

  return mcpRequest({ requestId, id }, method, params, tools)
}

const mcpRequest = (
  address: Address,
  method: string,
  params: unknown,
  tools: ToolAliases,
): McpAction => {
  const { requestId, id } = address

  switch (method) {
    case 'initialize':
      return reply(
        rpcReply(address, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: mcpServer, version: '1.0.0' },
        }),
      )
    case 'tools/list':
      return reply(
        rpcReply(address, {
          tools: Array.from(tools, ([name, { description, inputSchema }]) => ({
            name,
            description,
            inputSchema,
            _meta: { 'anthropic/maxResultSizeChars': 999_999_999 },
          })),
        }),
      )
    case 'tools/call': {
      const call = decodeToolCall(params)

      return Option.isSome(call)
        ? {
            _tag: 'Call',
            ...address,
            name: call.value.name,
            toolUseId: call.value._meta?.['claudecode/toolUseId'],
          }
        : { _tag: 'Malformed', line: toolReply(address, 'Malformed tool call.', true) }
    }
    case 'ping':
      return reply(rpcReply(address, {}))
    default:
      return reply(
        controlResponseLine(requestId, {
          mcp_response: {
            jsonrpc: '2.0',
            id,
            error: { code: -32_601, message: 'Method not found' },
          },
        }),
      )
  }
}

export const respondToControl = (
  message: ControlRequest,
  tools: ToolAliases,
  expected: (name: string, id: string | undefined) => boolean,
): McpAction => {
  const { request } = message

  if (request.subtype === 'mcp_message') {
    return mcpControl({ ...message, request }, tools)
  }

  if (request.subtype === 'unknown') {
    return reply(
      controlErrorLine(
        message.request_id,
        `Unsupported control request: ${request.requestedSubtype}`,
      ),
    )
  }

  const allowed =
    request.tool_name.startsWith(mcpPrefix) &&
    expected(request.tool_name.slice(mcpPrefix.length), request.tool_use_id)

  const decision = allowed
    ? { behavior: 'allow', updatedInput: request.input ?? {} }
    : { behavior: 'deny', message: 'Tool call was not in the streamed response.' }

  return reply(controlResponseLine(message.request_id, decision))
}
