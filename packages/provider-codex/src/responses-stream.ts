import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import type { ResponseItem } from '@harness/agent-loop/thread-projections'
import { ToolCallId } from '@harness/contracts/ids'
import { Array, Effect, Option, Schema, Stream } from 'effect'
import { Sse } from 'effect/encoding'
import type { HttpClientResponse } from 'effect/http'

import { ErrorBody, responsesFailure } from './responses-errors.ts'

const EventData = Schema.fromJsonString(Schema.Json)
const Envelope = Schema.Struct({ type: Schema.NonEmptyString })
const TextDelta = Schema.Struct({ delta: Schema.String })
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

const ItemDone = Schema.Struct({ item: Schema.Unknown })

const Usage = Schema.Struct({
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
})

const Terminal = Schema.Struct({
  response: Schema.Struct({
    status: Schema.optionalKey(Schema.Literals(['completed', 'incomplete', 'failed', 'cancelled'])),
    end_turn: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    incomplete_details: Schema.optionalKey(Schema.NullOr(Schema.Struct({ reason: Schema.String }))),
    usage: Schema.optionalKey(Schema.NullOr(Usage)),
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

const partial = (status: typeof ItemStatus.Type | undefined) =>
  status === 'incomplete' || status === 'in_progress'

const closeItem = Effect.fnUntraced(function* (item: unknown, model: string) {
  const { type } = yield* decode(Envelope, item, 'closed item type')

  switch (type) {
    case 'message': {
      const { content, status } = yield* decode(MessageItem, item, 'message item')
      const parts = yield* readParts(content, 'output_text')

      return partial(status) || parts.length === 0
        ? Option.none<ResponseItem>()
        : Option.some<ResponseItem>({ _tag: 'AssistantText', text: parts.join('') })
    }
    case 'reasoning': {
      const { summary, content, encrypted_content } = yield* decode(
        ReasoningItem,
        item,
        'reasoning item',
      )

      const summaryText = yield* readParts(summary, 'summary_text')
      const contentText = yield* readParts(content, 'reasoning_text')
      const text = summaryText.join('\n\n') || contentText.join('\n\n')

      return Option.some<ResponseItem>(
        encrypted_content
          ? { _tag: 'Reasoning', text, signature: { model, value: encrypted_content } }
          : { _tag: 'Reasoning', text },
      )
    }
    case 'function_call': {
      const call = yield* decode(FunctionCallItem, item, 'function call item')

      if (partial(call.status)) {
        return Option.none<ResponseItem>()
      }

      return Option.some<ResponseItem>({
        _tag: 'ToolCall',
        name: call.name,
        toolCallId: call.call_id,
        arguments: yield* decode(ToolArguments, call.arguments, 'tool arguments'),
      })
    }
    default:
      return Option.none<ResponseItem>()
  }
})

const readUsage = (usage: typeof Terminal.Type.response.usage) => {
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
