import type { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Context, Data } from 'effect'
import type { Stream } from 'effect'

import type { ModelMessage, ResponseItem } from './thread-projections.ts'

export type ModelRequest = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly responseId: ResponseId
  readonly messages: ReadonlyArray<ModelMessage>
  readonly tools: ReadonlyArray<string>
}

export type ProviderEvent =
  | { readonly _tag: 'TextDelta'; readonly text: string }
  | { readonly _tag: 'ItemClosed'; readonly item: ResponseItem }
  | {
      readonly _tag: 'ResponseEnded'
      readonly stopReason: 'Stop' | 'ToolUse' | 'Length'
      readonly unfinished: boolean
    }

export class ProviderError extends Data.TaggedError('ProviderError')<{
  readonly reason: 'StreamFailed' | 'MissingResponseEnd' | 'DuplicateToolCall'
}> {}

export class ModelProvider extends Context.Service<
  ModelProvider,
  {
    readonly stream: (request: ModelRequest) => Stream.Stream<ProviderEvent, ProviderError>
  }
>()('@harness/agent-loop/ModelProvider') {}
