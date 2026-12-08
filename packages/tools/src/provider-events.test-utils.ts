import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import { ToolCallId } from '@harness/contracts/ids'
import type { Schema } from 'effect'

export const call = (name: string, id: string, args: Schema.Json): ProviderEvent => ({
  _tag: 'ItemClosed',
  item: { _tag: 'ToolCall', name, toolCallId: ToolCallId.make(id), arguments: args },
})

export const end = (stopReason: 'ToolUse' | 'Stop'): ProviderEvent => ({
  _tag: 'ResponseEnded',
  stopReason,
  unfinished: false,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
})
