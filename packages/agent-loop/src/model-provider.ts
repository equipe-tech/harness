import type { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Context, Data } from 'effect'
import type { Stream } from 'effect'

import type { ModelMessage, ResponseItem } from './thread-projections.ts'
import type { ToolDefinition } from './tool-registry.ts'

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

type ModelConfiguration = {
  readonly model: string
  readonly thinking: ThinkingLevel
  readonly systemPrompt: string
}

export class ModelSettings extends Context.Service<ModelSettings, ModelConfiguration>()(
  '@harness/agent-loop/ModelSettings',
) {}

export type ModelRequest = ModelConfiguration & {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly responseId: ResponseId
  readonly messages: ReadonlyArray<ModelMessage>
  readonly tools: ReadonlyArray<ToolDefinition>
}

export type ModelUsage = {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

export type ProviderEvent =
  | { readonly _tag: 'TextDelta'; readonly text: string }
  | { readonly _tag: 'ItemClosed'; readonly item: ResponseItem }
  | {
      readonly _tag: 'ResponseEnded'
      readonly stopReason: 'Stop' | 'ToolUse' | 'Length'
      readonly unfinished: boolean
      readonly usage: ModelUsage
    }

export class ProviderError extends Data.TaggedError('ProviderError')<{
  readonly message: string
  readonly reason:
    | 'StreamFailed'
    | 'MissingResponseEnd'
    | 'DuplicateToolCall'
    | 'TransportFailed'
    | 'ProviderUnavailable'
    | 'BillingRestricted'
    | 'InvalidRequest'
    | 'InvalidResponse'
    | 'InactivityTimeout'
    | 'ThreadBusy'
}> {}

export class ModelProvider extends Context.Service<
  ModelProvider,
  {
    readonly stream: (request: ModelRequest) => Stream.Stream<ProviderEvent, ProviderError>
  }
>()('@harness/agent-loop/ModelProvider') {}
