import {
  ProviderError,
  responseTiming,
  timestampProviderBatch,
} from '@harness/agent-loop/model-provider'
import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import type { ResponseItem } from '@harness/agent-loop/thread-projections'
import { ToolCallId } from '@harness/contracts/ids'
import { Array, Effect, Option, Schema, Stream } from 'effect'
import { Sse } from 'effect/encoding'
import type { HttpClientResponse } from 'effect/http'

import { ErrorBody, responsesFailure, responsesStreamFailure } from './responses-errors.ts'

const EventData = Schema.fromJsonString(Schema.Json)
const Envelope = Schema.Struct({ type: Schema.NonEmptyString })
const OutputIndex = Schema.optionalKey(Schema.Natural)
const TextDelta = Schema.Struct({ delta: Schema.String, output_index: OutputIndex })

const isGeneratedDelta = Schema.is(
  Schema.Struct({
    type: Schema.Literals([
      'response.output_text.delta',
      'response.refusal.delta',
      'response.reasoning_text.delta',
      'response.reasoning_summary_text.delta',
      'response.function_call_arguments.delta',
      'response.custom_tool_call_input.delta',
    ]),
    delta: Schema.NonEmptyString,
  }),
)

const ToolArguments = Schema.fromJsonString(Schema.Json)
const TextPart = Schema.Struct({ text: Schema.String })
const RefusalPart = Schema.Struct({ refusal: Schema.String })
const Parts = Schema.Array(Schema.Unknown)
const ItemStatus = Schema.optionalKey(Schema.Literals(['completed', 'incomplete', 'in_progress']))

const MessageItem = Schema.Struct({ content: Parts, status: ItemStatus })

const ReasoningItem = Schema.Struct({
  summary: Schema.optionalKey(Schema.NullOr(Parts)),
  content: Schema.optionalKey(Schema.NullOr(Parts)),
  encrypted_content: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const FunctionCallItem = Schema.Struct({
  call_id: ToolCallId,
  name: Schema.NonEmptyString,
  arguments: Schema.String,
  status: ItemStatus,
})

const CustomCallItem = Schema.Struct({
  call_id: ToolCallId,
  name: Schema.NonEmptyString,
  input: Schema.String,
  status: ItemStatus,
})

const ItemDone = Schema.Struct({ item: Schema.Unknown, output_index: OutputIndex })

const Usage = Schema.NullishOr(
  Schema.Struct({
    input_tokens: Schema.Natural,
    output_tokens: Schema.Natural,
    input_tokens_details: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          cached_tokens: Schema.optionalKey(Schema.Natural),
          cache_write_tokens: Schema.optionalKey(Schema.Natural),
        }),
      ),
    ),
  }),
)

const Terminal = Schema.Struct({
  response: Schema.Struct({
    status: Schema.optionalKey(Schema.Literals(['completed', 'incomplete', 'failed', 'cancelled'])),
    end_turn: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    incomplete_details: Schema.optionalKey(Schema.NullOr(Schema.Struct({ reason: Schema.String }))),
    error: Schema.optionalKey(Schema.NullOr(ErrorBody.fields.error)),
    usage: Schema.optionalKey(Schema.Unknown),
  }),
})

const ErrorEvent = Schema.Struct({
  code: Schema.optionalKey(Schema.NullOr(Schema.String)),
  error: Schema.optionalKey(ErrorBody.fields.error),
})

const invalid = (detail: string) =>
  new ProviderError({
    reason: 'InvalidResponse',
    message: `Invalid ChatGPT Responses ${detail}.`,
  })

const decode = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: unknown,
  detail: string,
) => Schema.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(() => invalid(detail)))

const readPart = Effect.fnUntraced(function* (
  part: unknown,
  textType: 'output_text' | 'summary_text' | 'reasoning_text',
) {
  const { type } = yield* decode(Envelope, part, 'content part type')

  if (type === textType) {
    const { text } = yield* decode(TextPart, part, 'text part')

    return Option.some(text)
  }

  if (textType === 'output_text' && type === 'refusal') {
    const { refusal } = yield* decode(RefusalPart, part, 'refusal part')

    return Option.some(refusal)
  }

  return Option.none<string>()
})

const readParts = (
  parts: typeof Parts.Type | null | undefined,
  textType: 'output_text' | 'summary_text' | 'reasoning_text',
) =>
  Effect.forEach(parts ?? [], (part) => readPart(part, textType)).pipe(Effect.map(Array.getSomes))

const closeReasoning = Effect.fnUntraced(function* (item: unknown, model: string) {
  const { summary, content, encrypted_content } = yield* decode(
    ReasoningItem,
    item,
    'reasoning item',
  )

  const summaryText = yield* readParts(summary, 'summary_text')
  const contentText = yield* readParts(content, 'reasoning_text')
  const text = summaryText.join('\n\n') || contentText.join('\n\n')

  if (encrypted_content) {
    return Option.some<ResponseItem>({
      _tag: 'Reasoning',
      text,
      signature: { model, value: encrypted_content },
    })
  }

  return text ? Option.some<ResponseItem>({ _tag: 'Reasoning', text }) : Option.none<ResponseItem>()
})

const closeCustomCall = Effect.fnUntraced(function* (item: unknown) {
  const call = yield* decode(CustomCallItem, item, 'free-form tool call item')

  return call.status === 'incomplete' || call.status === 'in_progress'
    ? Option.none<ResponseItem>()
    : Option.some<ResponseItem>({
        _tag: 'ToolCall',
        name: call.name,
        toolCallId: call.call_id,
        arguments: { code: call.input },
        format: 'freeform',
      })
})

const closeItem = Effect.fnUntraced(function* (item: unknown, model: string) {
  const { type } = yield* decode(Envelope, item, 'closed item type')

  switch (type) {
    case 'message': {
      const { content, status } = yield* decode(MessageItem, item, 'message item')
      const parts = yield* readParts(content, 'output_text')
      const text = parts.join('')

      return status === 'in_progress' || !text
        ? Option.none<ResponseItem>()
        : Option.some<ResponseItem>({ _tag: 'AssistantText', text })
    }
    case 'reasoning':
      return yield* closeReasoning(item, model)
    case 'function_call': {
      const call = yield* decode(FunctionCallItem, item, 'function call item')

      if (call.status === 'incomplete' || call.status === 'in_progress') {
        return Option.none<ResponseItem>()
      }

      return Option.some<ResponseItem>({
        _tag: 'ToolCall',
        name: call.name,
        toolCallId: call.call_id,
        arguments: yield* decode(ToolArguments, call.arguments, 'tool arguments'),
      })
    }
    case 'custom_tool_call':
      return yield* closeCustomCall(item)
    default:
      return Option.none<ResponseItem>()
  }
})

const readUsage = (usage: typeof Usage.Type) => {
  if (!usage) {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }

  const cacheRead = usage.input_tokens_details?.cached_tokens ?? 0
  const cacheWrite = usage.input_tokens_details?.cache_write_tokens ?? 0

  return {
    input: Math.max(0, usage.input_tokens - cacheRead - cacheWrite),
    output: usage.output_tokens,
    cacheRead,
    cacheWrite,
  }
}

interface ResponseState {
  readonly startedAt: bigint
  firstDeltaAt?: bigint
  progress: 'Empty' | 'Output' | 'ToolCall'
  readonly openText: Set<number | undefined>
}

const terminalFailure = (
  { status, error, incomplete_details }: typeof Terminal.Type.response,
  type: string,
) => {
  if (status === 'failed' || type === 'response.failed') {
    return responsesFailure(undefined, error?.code, error?.type)
  }

  if (status === 'cancelled' || incomplete_details?.reason === 'content_filter') {
    return responsesFailure()
  }
}

const endResponse = Effect.fnUntraced(function* (
  data: Schema.Json,
  type: string,
  { progress, openText, startedAt, firstDeltaAt }: ResponseState,
  receivedAt: bigint,
) {
  const { response } = yield* decode(Terminal, data, 'terminal event')
  const failure = terminalFailure(response, type)

  if (failure) {
    return yield* failure
  }

  const incomplete = type === 'response.incomplete' || response.status === 'incomplete'
  const unfinished = !incomplete && response.end_turn === false

  if (!incomplete && openText.size > 0) {
    return yield* invalid('completed response with unclosed text')
  }

  if (unfinished && progress === 'Empty') {
    return yield* invalid('unfinished response with no replayable items')
  }

  const usage = yield* decode(Usage, response.usage, 'usage')

  return Option.some<ProviderEvent>({
    _tag: 'ResponseEnded',
    stopReason: incomplete ? 'Length' : progress === 'ToolCall' ? 'ToolUse' : 'Stop',
    unfinished,
    usage: readUsage(usage),
    ...responseTiming(startedAt, firstDeltaAt, receivedAt),
  })
})

const streamError = Effect.fnUntraced(function* (data: Schema.Json, hasImages: boolean) {
  const { code, error } = yield* decode(ErrorEvent, data, 'error event')

  return yield* responsesStreamFailure(code, error, hasImages)
})

const closeOutput = Effect.fnUntraced(function* (
  data: Schema.Json,
  model: string,
  state: ResponseState,
) {
  const { item, output_index } = yield* decode(ItemDone, data, 'closed item')
  const closed = yield* closeItem(item, model)

  if (Option.isNone(closed)) {
    return Option.none<ProviderEvent>()
  }

  if (closed.value._tag === 'AssistantText') {
    state.openText.delete(output_index)
  }

  if (closed.value._tag === 'ToolCall') {
    state.progress = 'ToolCall'
  } else if (state.progress === 'Empty') {
    state.progress = 'Output'
  }

  return Option.some<ProviderEvent>({
    _tag: 'ItemClosed',
    item: closed.value,
    itemIndex: output_index,
  })
})

const translate = Effect.fnUntraced(function* (
  data: Schema.Json,
  receivedAt: bigint,
  model: string,
  hasImages: boolean,
  state: ResponseState,
) {
  const { type } = yield* decode(Envelope, data, 'event envelope')

  switch (type) {
    case 'response.output_text.delta':
    case 'response.refusal.delta': {
      const { delta, output_index } = yield* decode(TextDelta, data, 'text delta')

      if (delta) {
        state.openText.add(output_index)
      }

      return Option.some<ProviderEvent>({ _tag: 'TextDelta', text: delta, itemIndex: output_index })
    }
    case 'response.output_item.done':
      return yield* closeOutput(data, model, state)
    case 'response.completed':
    case 'response.done':
    case 'response.incomplete':
    case 'response.failed':
      return yield* endResponse(data, type, state, receivedAt)
    case 'error':
      return yield* streamError(data, hasImages)
    default:
      return Option.none<ProviderEvent>()
  }
})

export const responsesStream = (
  response: HttpClientResponse.HttpClientResponse,
  model: string,
  hasImages: boolean,
  startedAt: bigint,
) =>
  response.stream.pipe(
    Stream.mapError(
      () =>
        new ProviderError({
          reason: 'TransportFailed',
          message: 'ChatGPT Responses body could not be read.',
        }),
    ),
    Stream.decodeText(),
    Stream.pipeThroughChannel(Sse.decode()),
    Stream.mapError((error) => (error._tag === 'ProviderError' ? error : invalid('SSE event'))),
    Stream.timeoutOrElse({
      duration: '4 minutes',
      orElse: () =>
        Stream.fail(
          new ProviderError({
            reason: 'InactivityTimeout',
            message: 'ChatGPT Responses sent no events for four minutes.',
          }),
        ),
    }),
    Stream.mapArrayEffect(timestampProviderBatch),
    Stream.mapAccumEffect(
      (): ResponseState => ({ startedAt, progress: 'Empty', openText: new Set() }),
      Effect.fnUntraced(function* (state, { value, receivedAt }) {
        const data = yield* decode(EventData, value.data, 'SSE data')

        if (state.firstDeltaAt === undefined && isGeneratedDelta(data)) {
          state.firstDeltaAt = receivedAt
        }

        const event = yield* translate(data, receivedAt, model, hasImages, state)

        return [state, Option.toArray(event)] as const
      }),
    ),
    Stream.concat(
      Stream.fail(
        new ProviderError({
          reason: 'MissingResponseEnd',
          message: 'ChatGPT Responses closed before a terminal event.',
        }),
      ),
    ),
    Stream.takeUntil((event) => event._tag === 'ResponseEnded'),
  )
