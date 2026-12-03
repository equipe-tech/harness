import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import type { ResponseItem } from '@harness/agent-loop/thread-projections'
import { ToolCallId } from '@harness/contracts/ids'
import { Effect, Option, Schema, Stream } from 'effect'
import { Sse } from 'effect/encoding'
import type { HttpClientResponse } from 'effect/http'

import { ErrorBody, responsesFailure } from './responses-errors.ts'

const EventData = Schema.fromJsonString(Schema.Json)
const Envelope = Schema.Struct({ type: Schema.NonEmptyString })
const TextDelta = Schema.Struct({ delta: Schema.String })
const ToolArguments = Schema.fromJsonString(Schema.Json)
const ReasoningPart = Schema.Struct({ text: Schema.String })

const TextPart = Schema.Union([
  Schema.Struct({ type: Schema.Literal('output_text'), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal('refusal'), refusal: Schema.String }),
])

const ItemStatus = Schema.optionalKey(Schema.Literals(['completed', 'incomplete', 'in_progress']))

const Item = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('message'),
    content: Schema.Array(TextPart),
    status: ItemStatus,
  }),
  Schema.Struct({
    type: Schema.Literal('reasoning'),
    summary: Schema.optionalKey(Schema.NullOr(Schema.Array(ReasoningPart))),
    content: Schema.optionalKey(Schema.NullOr(Schema.Array(ReasoningPart))),
    encrypted_content: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal('function_call'),
    call_id: ToolCallId,
    name: Schema.NonEmptyString,
    arguments: Schema.String,
    status: ItemStatus,
  }),
])

const ItemDone = Schema.Struct({ item: Item })

const Terminal = Schema.Struct({
  response: Schema.Struct({
    status: Schema.optionalKey(Schema.Literals(['completed', 'incomplete', 'failed', 'cancelled'])),
    end_turn: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    incomplete_details: Schema.optionalKey(Schema.NullOr(Schema.Struct({ reason: Schema.String }))),
    usage: Schema.Struct({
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
  }),
})

const Failed = Schema.Struct({ response: ErrorBody })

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

const reasoningText = (parts: ReadonlyArray<typeof ReasoningPart.Type> | null | undefined) =>
  parts?.map(({ text }) => text).join('\n\n') ?? ''

const closeItem = Effect.fnUntraced(function* (item: typeof Item.Type, model: string) {
  if (
    item.type !== 'reasoning' &&
    (item.status === 'incomplete' || item.status === 'in_progress')
  ) {
    return Option.none<ResponseItem>()
  }

  switch (item.type) {
    case 'message':
      return Option.some<ResponseItem>({
        _tag: 'AssistantText',
        text: item.content
          .map((part) => (part.type === 'output_text' ? part.text : part.refusal))
          .join(''),
      })
    case 'reasoning': {
      const text = reasoningText(item.summary) || reasoningText(item.content)

      return Option.some<ResponseItem>(
        item.encrypted_content
          ? { _tag: 'Reasoning', text, signature: { model, value: item.encrypted_content } }
          : { _tag: 'Reasoning', text },
      )
    }
    case 'function_call':
      return Option.some<ResponseItem>({
        _tag: 'ToolCall',
        name: item.name,
        toolCallId: item.call_id,
        arguments: yield* decode(ToolArguments, item.arguments, 'tool arguments'),
      })
  }
})

const readUsage = (usage: typeof Terminal.Type.response.usage) => {
  const cacheRead = usage.input_tokens_details?.cached_tokens ?? 0
  const cacheWrite = usage.input_tokens_details?.cache_write_tokens ?? 0

  return {
    input: Math.max(0, usage.input_tokens - cacheRead - cacheWrite),
    output: usage.output_tokens,
    cacheRead,
    cacheWrite,
  }
}

const endResponse = Effect.fnUntraced(function* (
  data: Schema.Json,
  type: string,
  calledTool: boolean,
) {
  const { response } = yield* decode(Terminal, data, 'terminal event')
  const { status, usage, end_turn, incomplete_details } = response
  const incomplete = type === 'response.incomplete' || status === 'incomplete'

  if (
    status === 'failed' ||
    status === 'cancelled' ||
    incomplete_details?.reason === 'content_filter'
  ) {
    return yield* responsesFailure()
  }

  return Option.some<ProviderEvent>({
    _tag: 'ResponseEnded',
    stopReason: incomplete ? 'Length' : calledTool ? 'ToolUse' : 'Stop',
    unfinished: !incomplete && end_turn === false,
    usage: readUsage(usage),
  })
})

const streamError = Effect.fnUntraced(function* (data: Schema.Json) {
  const { code, error } = yield* decode(ErrorEvent, data, 'error event')

  return yield* responsesFailure(undefined, code ?? error?.code ?? error?.type)
})

const translate = Effect.fnUntraced(function* (raw: string, model: string, calledTool: boolean) {
  const data = yield* decode(EventData, raw, 'SSE data')
  const { type } = yield* decode(Envelope, data, 'event envelope')

  switch (type) {
    case 'response.output_text.delta':
    case 'response.refusal.delta': {
      const { delta } = yield* decode(TextDelta, data, 'text delta')

      return Option.some<ProviderEvent>({ _tag: 'TextDelta', text: delta })
    }
    case 'response.output_item.done': {
      const { item } = yield* decode(ItemDone, data, 'closed item')
      const closed = yield* closeItem(item, model)

      return Option.map(closed, (value): ProviderEvent => ({ _tag: 'ItemClosed', item: value }))
    }
    case 'response.completed':
    case 'response.done':
    case 'response.incomplete':
      return yield* endResponse(data, type, calledTool)
    case 'error':
      return yield* streamError(data)
    case 'response.failed': {
      const {
        response: { error },
      } = yield* decode(Failed, data, 'failure event')

      return yield* responsesFailure(undefined, error.code ?? error.type)
    }
    default:
      return Option.none<ProviderEvent>()
  }
})

export const responsesStream = (response: HttpClientResponse.HttpClientResponse, model: string) =>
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
      duration: '2 minutes',
      orElse: () =>
        Stream.fail(
          new ProviderError({
            reason: 'InactivityTimeout',
            message: 'ChatGPT Responses sent no events for two minutes.',
          }),
        ),
    }),
    Stream.mapAccumEffect(
      () => false,
      (calledTool, { data }) =>
        translate(data, model, calledTool).pipe(
          Effect.map(
            (event) =>
              [
                calledTool ||
                  Option.exists(
                    event,
                    (value) => value._tag === 'ItemClosed' && value.item._tag === 'ToolCall',
                  ),
                Option.toArray(event),
              ] as const,
          ),
        ),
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
