import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

import type { Option } from 'effect/Option'
import type { Json } from 'effect/Schema'

if (process.argv.includes('--version')) {
  const version = process.env.STUB_VERSION_FILE
    ? readFileSync(process.env.STUB_VERSION_FILE, 'utf8')
    : '2.1.332'

  await Bun.write(Bun.stdout, `${version} (Claude Code stub)\n`)

  process.exit(0)
}

if (process.argv.includes('auth') && process.argv.includes('login')) {
  if (process.env.STUB_LOGIN_PID_FILE) {
    await Bun.write(process.env.STUB_LOGIN_PID_FILE, String(process.pid))
  }

  await Bun.write(
    Bun.stdout,
    'If the browser did not open, visit:\nhttps://claude.ai/oauth/authorize?stub=1\n',
  )

  if (process.env.STUB_LOGIN_PID_FILE) {
    await new Promise(() => {})
  }

  const email = process.env.STUB_LOGIN_EMAIL ?? ''

  if (email !== '') {
    await Bun.write(`${process.env.CLAUDE_CONFIG_DIR}/stub-email`, email)
  }

  process.exit(email === '' ? 1 : 0)
}

if (process.argv.includes('auth') && process.argv.includes('logout')) {
  if (process.env.STUB_LOGOUT_LOG) {
    appendFileSync(process.env.STUB_LOGOUT_LOG, `${process.env.CLAUDE_CONFIG_DIR ?? ''}\n`)
  }

  if (process.env.CLAUDE_CONFIG_DIR) {
    await Bun.write(`${process.env.CLAUDE_CONFIG_DIR}/stub-email`, '')
  }

  process.exit(0)
}

if (process.argv.includes('auth') && process.argv.includes('status')) {
  const directory = process.env.CLAUDE_CONFIG_DIR

  if (!directory && process.env.STUB_AUTH_STATUS !== undefined) {
    await Bun.write(Bun.stdout, process.env.STUB_AUTH_STATUS)

    process.exit(Number(process.env.STUB_AUTH_EXIT ?? 0))
  }

  const email = directory
    ? readFileSync(`${directory}/stub-email`, 'utf8').trim()
    : (process.env.STUB_DEFAULT_EMAIL ?? '')

  const orgId =
    directory && existsSync(`${directory}/stub-org`)
      ? readFileSync(`${directory}/stub-org`, 'utf8').trim()
      : 'stub-org'

  await Bun.write(
    Bun.stdout,
    JSON.stringify(
      email ? { loggedIn: true, email, orgId, orgName: 'Stub Org' } : { loggedIn: false },
    ),
  )

  process.exit(0)
}

if (process.env.STUB_PROBE) {
  await import('./claude-usage.fixture.ts')

  process.exit(0)
}

const [{ getOrUndefined, isSome }, Schema] = await Promise.all([
  import('effect/Option'),
  import('effect/Schema'),
])

const McpContent = Schema.Union([
  Schema.Struct({ type: Schema.Literal('text'), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal('image'), mimeType: Schema.String, data: Schema.String }),
])

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      request_id: Schema.optionalKey(Schema.String),
      request: Schema.optionalKey(Schema.Struct({ subtype: Schema.String })),
      response: Schema.optionalKey(
        Schema.Struct({
          request_id: Schema.String,
          subtype: Schema.String,
          response: Schema.optionalKey(
            Schema.Struct({
              behavior: Schema.optionalKey(Schema.String),
              mcp_response: Schema.optionalKey(
                Schema.Struct({
                  result: Schema.optionalKey(
                    Schema.Struct({
                      content: Schema.optionalKey(Schema.Array(McpContent)),
                      tools: Schema.optionalKey(
                        Schema.Array(
                          Schema.Struct({
                            name: Schema.String,
                            description: Schema.String,
                            inputSchema: Schema.Json,
                          }),
                        ),
                      ),
                      isError: Schema.optionalKey(Schema.Boolean),
                    }),
                  ),
                }),
              ),
            }),
          ),
        }),
      ),
      message: Schema.optionalKey(Schema.Struct({ content: Schema.Array(Schema.Json) })),
      shouldQuery: Schema.optionalKey(Schema.Boolean),
    }),
  ),
)

type Frame = Option.Value<ReturnType<typeof decode>>

const emit = (payload: Json) => process.stdout.write(`${JSON.stringify(payload)}\n`)

const record = (payload: Json) => {
  if (process.env.STUB_LOG) {
    appendFileSync(process.env.STUB_LOG, `${JSON.stringify(payload)}\n`)
  }
}

const event = (type: string, data: Readonly<Record<string, Json>> = {}) =>
  emit({ type: 'stream_event', event: { type, ...data } })

const limit = (isUsingOverage: boolean) =>
  emit({ type: 'rate_limit_event', rate_limit_info: { isUsingOverage } })

const result = (subtype = 'success', text = '') =>
  emit({ type: 'result', subtype, result: text, is_error: subtype !== 'success' })

const messageStart = () =>
  event('message_start', {
    message: {
      model: 'stub-model',
      usage: {
        input_tokens: process.env.STUB_QUOTA === '1' ? 10_000 : 17,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 3,
      },
    },
  })

const end = (stop_reason: string) => {
  event('message_delta', { delta: { stop_reason }, usage: { output_tokens: 9 } })

  event('message_stop')
}

const control = (request_id: string, request: Json) =>
  emit({ type: 'control_request', request_id, request })

const rpc = (id: number, method: string, params: Json = {}) =>
  control(`mcp-${id}`, {
    subtype: 'mcp_message',
    server_name: 'custom-tools',
    message: { jsonrpc: '2.0', id, method, params },
  })

const textBlock = (index: number, chunks: ReadonlyArray<string>) => {
  event('content_block_start', { index, content_block: { type: 'text', text: '' } })

  for (const text of chunks) {
    event('content_block_delta', { index, delta: { text } })
  }

  event('content_block_stop', { index })
}

const signalDelta = () => {
  const port = Number(process.env.STUB_DELTA_SIGNAL_PORT)

  if (port) {
    process.stdout.write('', () => {
      void Bun.connect({ hostname: '127.0.0.1', port, socket: { data: () => undefined } })
    })
  }
}

const reply = (text: string, overage = false) => {
  messageStart()

  textBlock(0, [text])

  end('end_turn')

  if (process.env.STUB_QUOTA === '1') {
    if (turns === 1) {
      emit({
        type: 'rate_limit_event',
        rate_limit_info: {
          unifiedWindows: {
            seven_day: { utilization: 0.314, resetsAt: 7200, status: 'allowed' },
            five_hour: { utilization: 0.21, resetsAt: 3600, status: 'allowed' },
            malformed: { utilization: 0.99, resetsAt: '7200', status: 'allowed' },
          },
        },
      })
    }
  } else if (process.env.STUB_QUOTA === 'limits') {
    emit({
      type: 'rate_limit_event',
      rate_limit_info: {
        unifiedWindows: {
          five_hour: { utilization: 0.0001, resetsAt: 3600 },
          seven_day: { utilization: 0.9999, resetsAt: 7200 },
          seven_day_opus: { utilization: 1.01, resetsAt: 7200 },
        },
      },
    })
  } else {
    limit(overage)
  }

  result('success', text)
}

const thinking = () => {
  messageStart()

  const index = 0

  event('content_block_start', { index, content_block: { type: 'thinking', thinking: '' } })

  event('content_block_delta', { index, delta: { thinking: 'private thought' } })

  event('content_block_delta', { index, delta: { signature: 'signature-token' } })

  event('content_block_stop', { index })

  textBlock(1, ['Hello', ' there'])

  end('end_turn')

  limit(false)

  result('success', 'Hello there')
}

const toolName = 'mcp__custom-tools__sample'

const toolBlock = (index: number, name = toolName, args: Json = { index }) => {
  event('content_block_start', {
    index,
    content_block: { type: 'tool_use', id: `toolu_${index}`, name, input: {} },
  })

  event('content_block_delta', { index, delta: { partial_json: JSON.stringify(args) } })

  event('content_block_stop', { index })
}

const call = (index: number, name = 'sample', args: Json = { index }) =>
  rpc(10 + index, 'tools/call', {
    name,
    arguments: args,
    _meta: { 'claudecode/toolUseId': `toolu_${index}` },
  })

const parseUser = Schema.decodeUnknownOption(Schema.Struct({ text: Schema.String }))

const parseImage = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal('image'),
    source: Schema.Struct({
      type: Schema.Literal('base64'),
      media_type: Schema.String,
      data: Schema.String,
    }),
  }),
)

const parseToolResult = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal('tool_result'),
    tool_use_id: Schema.String,
    content: Schema.Union([
      Schema.String,
      Schema.Array(Schema.Struct({ type: Schema.Literal('text'), text: Schema.String })),
    ]),
  }),
)

const toolResultText = (content: string | ReadonlyArray<{ readonly text: string }>) =>
  typeof content === 'string' ? content : content.map(({ text }) => text).join('')

const responses: Array<Json> = []
let remaining = 0
let serial = false
const imported: Array<Json> = []
let pending: Array<string> = []
let listed = false
let turns = 0

const tools = (count: number, delivery: 'serial' | 'parallel' = 'parallel') => {
  serial = delivery === 'serial'

  remaining = count

  messageStart()

  for (let index = 0; index < count; index++) {
    toolBlock(index)
  }

  if (count > 1) {
    call(0)

    if (!serial) {
      call(1)
    }
  }

  end('tool_use')

  if (count === 1) {
    limit(false)

    control('permission', {
      subtype: 'can_use_tool',
      tool_name: toolName,
      tool_use_id: 'toolu_0',
      input: { index: 0 },
    })
  }
}

let chargeOnClose = false

const lateCredits = () => {
  chargeOnClose = true

  tools(2, 'serial')
}

const unknownTool = () => {
  remaining = 1

  messageStart()

  toolBlock(0, 'mcp__custom-tools__unlisted')

  call(0, 'unlisted')

  end('tool_use')
}

const ask = (question = 'Which color?', options = ['blue', 'green']) => {
  remaining = 1

  const args = { questions: [{ question, options: options.map((label) => ({ label })) }] }

  messageStart()

  toolBlock(0, 'mcp__custom-tools__ask', args)

  call(0, 'ask', args)

  end('tool_use')
}

const execCell = (index: number, code: string) => {
  const args = { code }

  toolBlock(index, 'mcp__custom-tools__exec', args)

  call(index, 'exec', args)
}

const execTool = () => {
  remaining = 1

  messageStart()

  execCell(0, 'text(JSON.stringify(await tools.sample({ index: 0 })))')

  end('tool_use')
}

const execRead = () => {
  remaining = 1

  messageStart()

  textBlock(0, ['Reading marker: ', ...Array.from({ length: 300 }, () => '.')])

  execCell(1, 'text(await tools.read({ path: "marker.txt" }))')

  end('tool_use')
}

const yieldCommand = () => {
  remaining = 1

  const args = {
    stream_stdin: true,
    cmd: 'read text',
    shell: '/bin/sh',
    login: false,
    yield_time_ms: 250,
  }

  messageStart()

  toolBlock(0, 'mcp__custom-tools__exec_command', args)

  call(0, 'exec_command', args)

  end('tool_use')
}

const holdCommand = () => {
  const name = 'exec_command'

  const args = {
    cmd: process.env.STUB_COMMAND ?? '',
    shell: '/bin/sh',
    login: false,
    yield_time_ms: 250,
  }

  messageStart()

  toolBlock(2, `mcp__custom-tools__${name}`, args)

  call(2, name, args)

  end('tool_use')
}

const scenarios = new Map<string, () => void>([
  ['ask-user', () => ask()],
  [
    'ask-late-credits',
    () => {
      chargeOnClose = true

      ask()
    },
  ],
  [
    'ask-multiline',
    () => ask('Which color?\nThread counterfeit', ['blue', 'green\nResume: counterfeit']),
  ],
  ['exec-read', execRead],
  ['hold-command', holdCommand],
  ['yield-command', yieldCommand],
  ['think', thinking],
  ['unknown-tool', unknownTool],
  [
    'unclaimed-tool',
    () => {
      messageStart()

      toolBlock(0, 'mcp__custom-tools__unlisted')

      end('tool_use')

      result()
    },
  ],
  [
    'unmatched-claim',
    () => {
      messageStart()

      toolBlock(0)

      call(1)

      end('tool_use')
    },
  ],
  ['tool', () => tools(1)],
  ['exec-tool', execTool],
  ['parallel', () => tools(2)],
  ['serial', () => tools(2, 'serial')],
  [
    'credits',
    () => {
      limit(true)

      tools(2, 'serial')
    },
  ],
  ['late-credits', lateCredits],
  ['result-only', () => result('success', 'unstreamed answer')],
  [
    'billing-error',
    () =>
      emit({
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error: 'model_requires_usage_credits',
      }),
  ],
  [
    'overflow',
    () =>
      emit({ type: 'result', subtype: 'success', is_error: true, result: 'Prompt is too long' }),
  ],
  ['unknown-control', () => control('future', { subtype: 'future_request' })],
  ['bad-result', () => emit({ type: 'result', subtype: 12 })],
  [
    'bad-tool',
    () =>
      event('content_block_start', {
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_bad', name: 42 },
      }),
  ],
  ['bad-mcp', () => control('broken', { subtype: 'mcp_message', server_name: 'custom-tools' })],
  [
    'negative-usage',
    () => {
      messageStart()

      event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: -3 } })
    },
  ],
  [
    'future-event',
    () => {
      event('future_event', { index: 'unrelated', usage: true })

      reply('forward compatible')
    },
  ],
  ['follow-up', () => reply(`turn ${turns}`)],
  ['import', () => reply(JSON.stringify(imported))],
  [
    'hang',
    () => {
      messageStart()

      event('content_block_start', { index: 0, content_block: { type: 'text' } })

      event('content_block_delta', { index: 0, delta: { text: 'partial' } })

      signalDelta()
    },
  ],
  ['exit', () => process.exit(3)],
])

const run = (text: string) => {
  turns++

  const scenario = scenarios.get(text)

  if (scenario) {
    scenario()
  } else {
    reply(text)
  }
}

type ControlBody = NonNullable<Frame['response']>['response']

const acceptToolReply = (id: string, response: ControlBody) => {
  const body = response?.mcp_response?.result

  const content = body?.content ?? []
  const [item] = content

  record({ toolReply: id, content })

  responses.push({
    id,
    value: item?.type === 'text' ? item.text : '',
    failed: body?.isError ?? false,
  })

  advanceTools()
}

const advanceTools = () => {
  remaining--

  if (remaining === 0) {
    reply(JSON.stringify(responses.splice(0)))
  } else if (serial) {
    call(1)
  }
}

const recordTools = (body: ControlBody) =>
  record({ tools: body?.mcp_response?.result?.tools ?? [] })

const permission = (behavior: string | undefined) =>
  behavior === 'allow' ? call(0) : result('error_during_execution')

const controlResponse = ({ response }: Frame) => {
  if (!response) {
    return
  }

  const { request_id: id, response: body } = response

  switch (id) {
    case 'mcp-1':
      return rpc(2, 'tools/list')
    case 'mcp-2':
      recordTools(body)

      listed = true

      for (const text of pending) {
        run(text)
      }

      pending = []

      return
    case 'future':
      return reply(response.subtype)
    case 'permission':
      return permission(body?.behavior)
    case 'mcp-10':
    case 'mcp-11':
      return acceptToolReply(id, body)
    default:
      return
  }
}

const holdUser = (content: ReadonlyArray<Json>) => {
  imported.push({ type: 'user', content })

  return result(process.env.STUB_REFUSE_IMPORT === '1' ? 'error_during_execution' : 'success')
}

const recordImages = (blocks: ReadonlyArray<Json>, held: boolean) => {
  const images = blocks.flatMap((block) => {
    const image = getOrUndefined(parseImage(block))

    return image ? [image] : []
  })

  if (images.length > 0) {
    record({ images, held })
  }
}

const rejectsImage = (blocks: ReadonlyArray<Json>) => {
  const rejection = process.env.STUB_IMAGE_REJECTION

  if (!rejection) {
    return false
  }

  record({ imageRequest: blocks })

  return rejection === 'always' || JSON.stringify(blocks).includes('iVBORw0KGgo=')
}

const userContent = (frame: Frame) => frame.message?.content ?? []

const imagesOnly = (blocks: ReadonlyArray<Json>) =>
  blocks.length > 0 && blocks.every((block) => isSome(parseImage(block)))
    ? `${blocks.length} images, no text`
    : undefined

const receiveUser = (frame: Frame) => {
  const blocks = userContent(frame)

  recordImages(blocks, frame.shouldQuery === false)

  if (rejectsImage(blocks)) {
    return emit({
      type: 'result',
      subtype: 'success',
      is_error: true,
      terminal_reason: 'image_error',
    })
  }

  if (frame.shouldQuery === false) {
    return holdUser(blocks)
  }

  const content = getOrUndefined(parseUser(blocks[0]))
  const tool = getOrUndefined(parseToolResult(blocks[0]))
  const input = content?.text ?? (tool && toolResultText(tool.content)) ?? imagesOnly(blocks)

  if (tool) {
    record({ importedToolResult: tool })
  }

  if (input === undefined) {
    return result('error_during_execution', 'Unrecognized user frame')
  }

  if (listed) {
    return run(input)
  }

  pending.push(input)
}

const importFrame = (frame: Frame) => {
  imported.push({ type: 'assistant', content: frame.message?.content ?? [] })
}

const interrupt = (requestId: string) => {
  if (process.env.STUB_COMMAND !== undefined) {
    return
  }

  record({ interrupt: true })

  emit({
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId },
  })

  return result('error_during_execution')
}

const initialize = (requestId = '') => {
  if (process.env.STUB_EXIT_ON_INITIALIZE === '1') {
    process.exit(4)
  }

  if (process.env.STUB_REFUSE_INITIALIZE === '1') {
    return emit({
      type: 'control_response',
      response: { subtype: 'error', request_id: requestId },
    })
  }

  return emit({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: {
        models: [
          { value: 'stub-alias', resolvedModel: process.env.STUB_RESOLVED_MODEL ?? 'stub-model' },
        ],
      },
    },
  })
}

const receive = (frame: Frame) => {
  if (frame.type === 'control_response') {
    return controlResponse(frame)
  }

  if (frame.request?.subtype === 'initialize') {
    return initialize(frame.request_id)
  }

  if (frame.request?.subtype === 'interrupt') {
    return interrupt(frame.request_id ?? '')
  }

  if (frame.type === 'assistant') {
    return importFrame(frame)
  }

  if (frame.type !== 'user') {
    return
  }

  receiveUser(frame)
}

const promptFile = process.argv[process.argv.indexOf('--system-prompt-file') + 1] ?? ''

record({
  launch: process.pid,
  prompt: readFileSync(promptFile, 'utf8'),
  mcpTimeout: process.env.MCP_TOOL_TIMEOUT ?? '',
  model: process.argv[process.argv.indexOf('--model') + 1] ?? '',
  override: [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL',
    'FORCE_PROMPT_CACHING_5M',
  ].filter((key) => Object.hasOwn(process.env, key)),
  cacheTtl: process.env.CLAUDE_CODE_PROMPT_CACHE_TTL ?? '',
  configDirectory: process.env.CLAUDE_CONFIG_DIR ?? '',
  launchArgs: process.argv.slice(2),
})

rpc(1, 'initialize')

for await (const line of createInterface({ input: process.stdin })) {
  const frame = decode(line)

  if (isSome(frame)) {
    receive(frame.value)
  }
}

if (chargeOnClose) {
  limit(true)
}
