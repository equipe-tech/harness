import {
  ProviderError,
  responseTiming,
  timestampProviderBatch,
} from '@harness/agent-loop/model-provider'
import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import type { ResponseItem } from '@harness/agent-loop/thread-projections'
import { ToolCallId } from '@harness/contracts/ids'
import type { ResponseOutcome } from '@harness/contracts/thread-event'
import { Array, Effect, Option, Schema, Stream } from 'effect'
import { Sse } from 'effect/encoding'
import type { HttpClientResponse } from 'effect/http'

import { ErrorBody, responsesStreamFailure } from './responses-errors.ts'
import { errorOutcome, isTerminalType, responseOutcome, Terminal } from './responses-outcome.ts'
import type { ResponseProgress } from './responses-outcome.ts'
import { MessagePhase } from './responses-phase.ts'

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

const MessageItem = Schema.Struct({
  content: Parts,
  status: ItemStatus,
  phase: Schema.optionalKey(MessagePhase).pipe(
    Schema.catchDecoding(() => Effect.succeed(Option.none())),
  ),
})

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

    return Option.some({ type, text })
  }

  if (textType === 'output_text' && type === 'refusal') {
    const { refusal } = yield* decode(RefusalPart, part, 'refusal part')

    return Option.some({ type, text: refusal })
  }

  return Option.none()
})

const readParts = (
  parts: typeof Parts.Type | null | undefined,
  textType: 'output_text' | 'summary_text' | 'reasoning_text',
) =>
  Effect.forEach(parts ?? [], (part) => readPart(part, textType)).pipe(
    Effect.map(Array.getSomes),
    Effect.map((values) => ({
      text: values.map((value) => value.text).join(textType === 'output_text' ? '' : '\n\n'),
      refused: values.some((value) => value.type === 'refusal'),
    })),
  )

const closeMessage = Effect.fnUntraced(function* (item: unknown, state: ResponseProgress) {
  const { content, status, ...phase } = yield* decode(MessageItem, item, 'message item')
  const { text, refused } = yield* readParts(content, 'output_text')

  if (status === 'in_progress') {
    return Option.none<ResponseItem>()
  }

  state.refused ||= refused

  return text
    ? Option.some<ResponseItem>({ _tag: 'AssistantText', text, ...phase })
    : Option.none<ResponseItem>()
})

const closeReasoning = Effect.fnUntraced(function* (item: unknown, model: string) {
  const { summary, content, encrypted_content } = yield* decode(
    ReasoningItem,
    item,
    'reasoning item',
  )

  const summaryText = yield* readParts(summary, 'summary_text')
  const contentText = yield* readParts(content, 'reasoning_text')
  const text = summaryText.text || contentText.text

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

const closeItem = Effect.fnUntraced(function* (
  item: unknown,
  model: string,
  state: ResponseProgress,
) {
  const { type } = yield* decode(Envelope, item, 'closed item type')

  switch (type) {
    case 'message':
      return yield* closeMessage(item, state)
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

interface ResponseState extends ResponseProgress {
  readonly startedAt: bigint
  firstDeltaAt?: bigint
  readonly openText: Set<number | undefined>
}

const responseEnded = (
  outcome: ResponseOutcome,
  { startedAt, firstDeltaAt }: ResponseState,
  receivedAt: bigint,
  usage?: typeof Usage.Type,
) =>
  Option.some<ProviderEvent>({
    _tag: 'ResponseEnded',
    outcome,
    usage: readUsage(usage),
    ...responseTiming(startedAt, firstDeltaAt, receivedAt),
  })

const endResponse = Effect.fnUntraced(function* (
  data: Schema.Json,
  type: string,
  state: ResponseState,
  receivedAt: bigint,
) {
  const { response } = yield* decode(Terminal, data, 'terminal event')
  const outcome = responseOutcome(type, response, state)

  if (outcome._tag === 'ProviderError') {
    return yield* outcome
  }

  if (
    state.openText.size > 0 &&
    (outcome._tag === 'Completed' || outcome._tag === 'ToolUse' || outcome._tag === 'Unfinished')
  ) {
    return yield* invalid('completed response with unclosed text')
  }

  if (outcome._tag === 'Unfinished' && state.progress === 'Empty') {
    return yield* invalid('unfinished response with no replayable items')
  }

  const usage = yield* decode(Usage, response.usage, 'usage')

  return responseEnded(outcome, state, receivedAt, usage)
})

const streamError = Effect.fnUntraced(function* (
  data: Schema.Json,
  hasImages: boolean,
  state: ResponseState,
  receivedAt: bigint,
) {
  const { code, error } = yield* decode(ErrorEvent, data, 'error event')
  const outcome = errorOutcome(code, error?.code, error?.type)

  return outcome
    ? responseEnded(outcome, state, receivedAt)
    : yield* responsesStreamFailure(code, error, hasImages)
})

const closeOutput = Effect.fnUntraced(function* (
  data: Schema.Json,
  model: string,
  state: ResponseState,
) {
  const { item, output_index } = yield* decode(ItemDone, data, 'closed item')
  const closed = yield* closeItem(item, model, state)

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

  if (isTerminalType(type)) {
    return yield* endResponse(data, type, state, receivedAt)
  }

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
    case 'error':
      return yield* streamError(data, hasImages, state, receivedAt)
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
      duration: '2 minutes',
      orElse: () =>
        Stream.fail(
          new ProviderError({
            reason: 'InactivityTimeout',
            message: 'ChatGPT Responses sent no events for two minutes.',
          }),
        ),
    }),
    Stream.mapArrayEffect(timestampProviderBatch),
    Stream.mapAccumEffect(
      (): ResponseState => ({ startedAt, progress: 'Empty', refused: false, openText: new Set() }),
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
