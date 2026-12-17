import { Effect } from 'effect'

import type { ModelRequest } from '../../packages/agent-loop/src/model-provider.ts'
import type { ToolCallId } from '../../packages/contracts/src/ids.ts'
import { structuredHistory } from '../../packages/provider-claude/src/history-import.ts'
import { makeToolAliases, respondToControl } from '../../packages/provider-claude/src/mcp-inband.ts'
import { responsesRequest } from '../../packages/provider-codex/src/responses-request.ts'

const noImages = (): never => {
  throw new Error('The code mode comparison has no image fixtures.')
}

const codexBody = (request: ModelRequest) => {
  const freeform = new Set<ToolCallId>()

  const messages = request.messages.map((message) => {
    if (message._tag === 'ToolResult' && freeform.delete(message.toolCallId)) {
      return { ...message, format: 'freeform' as const }
    }

    if (message._tag !== 'ModelResponse') {
      return message
    }

    const items = message.items.map((item) => {
      if (item._tag !== 'ToolCall' || item.name !== 'exec') {
        return item
      }

      freeform.add(item.toolCallId)

      return { ...item, format: 'freeform' as const }
    })

    return { ...message, items }
  })

  return responsesRequest({ ...request, messages }, noImages).body
}

export const adapterBytes = (requests: ReadonlyArray<ModelRequest>) => {
  let codexRequestBytes = 0
  let claudeReplayBytes = 0

  for (const request of requests) {
    const aliases = Effect.runSync(makeToolAliases(request.tools))

    const listing = respondToControl(
      {
        type: 'control_request',
        request_id: 'fixture',
        request: {
          subtype: 'mcp_message',
          server_name: 'custom-tools',
          message: { id: 1, method: 'tools/list' },
        },
      },
      aliases,
      () => false,
    )

    const history = structuredHistory(request.messages, request.model, aliases, '5m', noImages)

    if (!history || listing._tag !== 'Reply' || !listing.line.includes('exec')) {
      throw new Error('The Claude adapter could not prepare a complete replay.')
    }

    codexRequestBytes += Buffer.byteLength(JSON.stringify(codexBody(request)))

    claudeReplayBytes +=
      Buffer.byteLength(request.systemPrompt) +
      Buffer.byteLength(listing.line) +
      Buffer.byteLength(JSON.stringify(history))
  }

  return { codexRequestBytes, claudeReplayBytes }
}
