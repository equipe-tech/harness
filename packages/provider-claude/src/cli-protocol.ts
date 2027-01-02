import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ImageMediaType } from '@harness/contracts/input-attachment'
import { Clock, Effect, Option, Schema } from 'effect'

const TokenCount = Schema.optionalKey(Schema.NullOr(Schema.Natural))

const Usage = Schema.Struct({
  input_tokens: TokenCount,
  output_tokens: TokenCount,
  cache_read_input_tokens: TokenCount,
  cache_creation_input_tokens: TokenCount,
  cache_creation: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ ephemeral_1h_input_tokens: TokenCount })),
  ),
})

export type WireUsage = typeof Usage.Type

const Block = Schema.Struct({
  type: Schema.String,
  text: Schema.optionalKey(Schema.String),
  thinking: Schema.optionalKey(Schema.String),
  signature: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.NonEmptyString),
  name: Schema.optionalKey(Schema.NonEmptyString),
  input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})

const ApiEvent = Schema.Struct({
  type: Schema.String,
  index: Schema.optionalKey(Schema.Number),
  message: Schema.optionalKey(
    Schema.Struct({ model: Schema.optionalKey(Schema.String), usage: Schema.optionalKey(Usage) }),
  ),
  content_block: Schema.optionalKey(Block),
  delta: Schema.optionalKey(
    Schema.Struct({
      text: Schema.optionalKey(Schema.String),
      thinking: Schema.optionalKey(Schema.String),
      signature: Schema.optionalKey(Schema.String),
      partial_json: Schema.optionalKey(Schema.String),
      stop_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  usage: Schema.optionalKey(Schema.NullOr(Usage)),
})

export type ApiEvent = typeof ApiEvent.Type & { readonly receivedAt: bigint }

const RpcId = Schema.Union([Schema.String, Schema.Number])

export type RpcId = typeof RpcId.Type

const McpRequest = Schema.Struct({
  subtype: Schema.Literal('mcp_message'),
  server_name: Schema.String,
  message: Schema.Struct({
    id: Schema.optionalKey(RpcId),
    method: Schema.String,
    params: Schema.optionalKey(Schema.Unknown),
  }),
})

const PermissionRequest = Schema.Struct({
  subtype: Schema.Literal('can_use_tool'),
  tool_name: Schema.String,
  tool_use_id: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})

const ControlEnvelope = Schema.Struct({
  type: Schema.Literal('control_request'),
  request_id: Schema.String,
  request: Schema.Unknown,
})

export type ControlRequest = Omit<typeof ControlEnvelope.Type, 'request'> & {
  readonly request:
    | typeof McpRequest.Type
    | typeof PermissionRequest.Type
    | { readonly subtype: 'unknown'; readonly requestedSubtype: string }
}

const KnownMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal('stream_event'), event: ApiEvent }),
  Schema.Struct({
    type: Schema.Literal('result'),
    subtype: Schema.String,
    is_error: Schema.optionalKey(Schema.Boolean),
    result: Schema.optionalKey(Schema.NullOr(Schema.String)),
    api_error: Schema.optionalKey(Schema.NullOr(Schema.String)),
    api_error_type: Schema.optionalKey(Schema.NullOr(Schema.String)),
    api_error_status: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    terminal_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
    error: Schema.optionalKey(Schema.NullOr(Schema.String)),
    errors: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    usage: Schema.optionalKey(Schema.NullOr(Usage)),
  }),
  Schema.Struct({
    type: Schema.Literal('rate_limit_event'),
    rate_limit_info: Schema.optionalKey(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal('control_response'),
    response: Schema.Struct({
      subtype: Schema.String,
      request_id: Schema.String,
      response: Schema.optionalKey(Schema.Unknown),
      error: Schema.optionalKey(Schema.Unknown),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal('assistant'),
    message: Schema.Struct({ content: Schema.Array(Block) }),
  }),
])

const RateLimitInfo = Schema.Struct({
  isUsingOverage: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  unifiedWindows: Schema.optionalKey(Schema.Unknown),
  rateLimitType: Schema.optionalKey(Schema.Unknown),
  utilization: Schema.optionalKey(Schema.Unknown),
  resetsAt: Schema.optionalKey(Schema.Unknown),
})

const decodeRateLimitInfo = Schema.decodeUnknownOption(RateLimitInfo)

export type CliMessage =
  | Exclude<typeof KnownMessage.Type, { type: 'rate_limit_event' | 'stream_event' | 'result' }>
  | { readonly type: 'stream_event'; readonly event: ApiEvent }
  | (Extract<typeof KnownMessage.Type, { type: 'result' }> & { readonly receivedAt: bigint })
  | ControlRequest
  | { readonly type: 'other' }
  | {
      readonly type: 'rate_limit_event'
      readonly info: Option.Option<typeof RateLimitInfo.Type>
      readonly observedAt: number
    }

export type CliResult = Extract<CliMessage, { type: 'result' }>

const decodeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json))
const decodeEnvelope = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.String }))

const decodeEventEnvelope = Schema.decodeUnknownOption(
  Schema.Struct({ event: Schema.Struct({ type: Schema.String }) }),
)

const decodeControlEnvelope = Schema.decodeUnknownOption(ControlEnvelope)
const decodeSubtype = Schema.decodeUnknownOption(Schema.Struct({ subtype: Schema.String }))
const decodeMcp = Schema.decodeUnknownOption(McpRequest)
const decodePermission = Schema.decodeUnknownOption(PermissionRequest)
const decodeKnown = Schema.decodeUnknownOption(KnownMessage)

const knownTypes = new Set([
  'stream_event',
  'result',
  'rate_limit_event',
  'control_response',
  'assistant',
])

const knownEvents = new Set([
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
])

export const invalidResponse = (message: string) =>
  new ProviderError({ reason: 'InvalidResponse', message })

const malformed = (frame: string) => Effect.fail(invalidResponse(`Malformed Claude CLI ${frame}.`))

const decodeControl = (json: Schema.Json): Effect.Effect<ControlRequest, ProviderError> => {
  const envelope = Option.getOrUndefined(decodeControlEnvelope(json))

  if (!envelope) {
    return malformed('control request')
  }

  const tag = Option.getOrUndefined(decodeSubtype(envelope.request))

  if (!tag) {
    return malformed('control request subtype')
  }

  const { subtype } = tag

  const request: Option.Option<ControlRequest['request']> =
    subtype === 'mcp_message'
      ? decodeMcp(envelope.request)
      : subtype === 'can_use_tool'
        ? decodePermission(envelope.request)
        : Option.some({ subtype: 'unknown', requestedSubtype: subtype })

  return Option.isSome(request)
    ? Effect.succeed({ ...envelope, request: request.value })
    : malformed(subtype)
}

export const decodeLine = (
  line: string,
  receivedAt: bigint,
): Effect.Effect<CliMessage, ProviderError> => {
  const json = Option.getOrUndefined(decodeJson(line))
  const envelope = Option.getOrUndefined(decodeEnvelope(json))

  if (!envelope || json === undefined) {
    return malformed('message envelope')
  }

  const { type } = envelope

  if (type === 'control_request') {
    return decodeControl(json)
  }

  let frame = type

  if (type === 'stream_event') {
    const event = Option.getOrUndefined(decodeEventEnvelope(json))

    if (!event) {
      return malformed('stream event envelope')
    }

    frame = event.event.type

    if (!knownEvents.has(frame)) {
      return Effect.succeed({ type: 'other' })
    }
  } else if (!knownTypes.has(type)) {
    return Effect.succeed({ type: 'other' })
  }

  return Option.match(decodeKnown(json), {
    onNone: () => malformed(frame),
    onSome: (message): Effect.Effect<CliMessage> => {
      if (message.type === 'stream_event') {
        return Effect.succeed({ type: message.type, event: { ...message.event, receivedAt } })
      }

      if (message.type === 'result') {
        return Effect.succeed({ ...message, receivedAt })
      }

      if (message.type !== 'rate_limit_event') {
        return Effect.succeed(message)
      }

      const info = decodeRateLimitInfo(message.rate_limit_info ?? {})

      return Effect.map(Clock.currentTimeMillis, (observedAt) => ({
        type: message.type,
        info,
        observedAt,
      }))
    },
  })
}

export const decodeToolArguments = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
)

export const decodeToolCall = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String,
    _meta: Schema.optionalKey(
      Schema.Struct({ 'claudecode/toolUseId': Schema.optionalKey(Schema.String) }),
    ),
  }),
)

export const decodeCancelledCall = Schema.decodeUnknownOption(Schema.Struct({ requestId: RpcId }))

export type PromptCacheTtl = '5m' | '1h'

export type CacheControl = { readonly type: 'ephemeral'; readonly ttl: PromptCacheTtl }

export type Text = {
  readonly type: 'text'
  readonly text: string
  readonly cache_control?: CacheControl
}

export type DocumentBlock = {
  readonly type: 'document'
  readonly source: {
    readonly type: 'base64'
    readonly media_type: 'application/pdf'
    readonly data: string
  }
  readonly cache_control?: CacheControl
}

export type UserContent =
  | Text
  | DocumentBlock
  | {
      readonly type: 'image'
      readonly source: {
        readonly type: 'base64'
        readonly media_type: ImageMediaType
        readonly data: string
      }
      readonly cache_control?: CacheControl
    }

export type UserBlock =
  | UserContent
  | {
      readonly type: 'tool_result'
      readonly tool_use_id: string
      readonly content: string | ReadonlyArray<UserContent>
      readonly is_error?: true
      readonly cache_control?: CacheControl
    }

export type AssistantBlock =
  | Text
  | {
      readonly type: 'thinking'
      readonly thinking: string
      readonly signature: string
    }
  | {
      readonly type: 'tool_use'
      readonly id: string
      readonly name: string
      readonly input: Schema.Json
      readonly cache_control?: CacheControl
    }

const line = (value: Schema.Json) => `${JSON.stringify(value)}\n`

export const userLine = (content: ReadonlyArray<UserBlock>, hold = false) => {
  const frame = { type: 'user', message: { role: 'user', content } }

  return line(hold ? { ...frame, shouldQuery: false } : frame)
}

export const assistantLine = (model: string, content: ReadonlyArray<AssistantBlock>) =>
  line({ type: 'assistant', message: { role: 'assistant', model, content } })

const requestLine = (requestId: string, request: Schema.Json) =>
  line({ type: 'control_request', request_id: requestId, request })

export const interruptLine = (requestId: string) => requestLine(requestId, { subtype: 'interrupt' })

export const initializeLine = (requestId: string) =>
  requestLine(requestId, { subtype: 'initialize' })

export const usageLine = (requestId: string) =>
  requestLine(requestId, { subtype: 'get_usage', skip_behaviors: true })

export const CliModel = Schema.Struct({
  value: Schema.String,
  resolvedModel: Schema.optionalKey(Schema.NonEmptyString),
})

const decodeModels = Schema.decodeUnknownOption(Schema.Struct({ models: Schema.Array(CliModel) }))

export const resolvedModelFrom = (response: unknown, requested: string) =>
  Option.getOrUndefined(decodeModels(response))?.models.find(({ value }) => value === requested)
    ?.resolvedModel

const decodeAccount = Schema.decodeUnknownOption(
  Schema.Struct({ account: Schema.Struct({ email: Schema.String }) }),
)

export const accountEmailFrom = (response: unknown) =>
  Option.getOrUndefined(decodeAccount(response))?.account.email

export const controlResponseLine = (requestId: string, response: Schema.Json) =>
  line({
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response },
  })

export const controlErrorLine = (requestId: string, error: string) =>
  line({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error } })
