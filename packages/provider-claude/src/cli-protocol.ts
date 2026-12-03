import { Schema } from 'effect'

const TokenCount = Schema.optionalKey(Schema.NullOr(Schema.Number))

const Usage = Schema.Struct({
  input_tokens: TokenCount,
  output_tokens: TokenCount,
  cache_read_input_tokens: TokenCount,
  cache_creation_input_tokens: TokenCount,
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

export type ApiEvent = typeof ApiEvent.Type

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

const CliMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal('stream_event'), event: ApiEvent }),
  Schema.Struct({
    type: Schema.Literal('result'),
    subtype: Schema.String,
    is_error: Schema.optionalKey(Schema.Boolean),
    result: Schema.optionalKey(Schema.NullOr(Schema.String)),
    error: Schema.optionalKey(Schema.NullOr(Schema.String)),
    errors: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    usage: Schema.optionalKey(Schema.NullOr(Usage)),
  }),
  Schema.Struct({
    type: Schema.Literal('rate_limit_event'),
    rate_limit_info: Schema.Struct({
      isUsingOverage: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal('control_request'),
    request_id: Schema.String,
    request: Schema.Union([McpRequest, PermissionRequest]),
  }),
  Schema.Struct({
    type: Schema.Literal('control_response'),
    response: Schema.Struct({ subtype: Schema.String, request_id: Schema.String }),
  }),
  Schema.Struct({
    type: Schema.Literal('assistant'),
    message: Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      content: Schema.Array(Block),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal('user'),
    message: Schema.Struct({ content: Schema.Union([Schema.String, Schema.Array(Schema.Json)]) }),
  }),
])

export type CliMessage = typeof CliMessage.Type

export type CliResult = Extract<CliMessage, { type: 'result' }>

export type ControlRequest = Extract<CliMessage, { type: 'control_request' }>

export const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(CliMessage))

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

export type Text = { readonly type: 'text'; readonly text: string }

export type UserBlock =
  | Text
  | {
      readonly type: 'tool_result'
      readonly tool_use_id: string
      readonly content: string
      readonly is_error?: true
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
    }

const line = (value: Schema.Json) => `${JSON.stringify(value)}\n`

export const userLine = (content: ReadonlyArray<UserBlock>, hold = false) => {
  const frame = { type: 'user', message: { role: 'user', content } }

  return line(hold ? { ...frame, shouldQuery: false } : frame)
}

export const assistantLine = (model: string, content: ReadonlyArray<AssistantBlock>) =>
  line({ type: 'assistant', message: { role: 'assistant', model, content } })

export const interruptLine = (requestId: string) =>
  line({ type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } })

export const controlResponseLine = (requestId: string, response: Schema.Json) =>
  line({
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response },
  })
