import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

import type { Option } from 'effect/Option'
import type { Json } from 'effect/Schema'

import type { StubFrame } from './claude-stub-script.fixture.ts'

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

const [
  { getOrUndefined, isSome },
  Schema,
  { emit, rpc, reply, result, run, advanceTools, permission, finish, scriptCall },
  { parseToolResult, frameText, scriptStep },
] = await Promise.all([
  import('effect/Option'),
  import('effect/Schema'),
  import('./claude-stub-response.fixture.ts'),
  import('./claude-stub-script.fixture.ts'),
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

const record = (payload: Json) => {
  if (process.env.STUB_LOG) {
    appendFileSync(process.env.STUB_LOG, `${JSON.stringify(payload)}\n`)
  }
}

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

const imported: Array<StubFrame> = []
let pending: Array<ReadonlyArray<Json>> = []
let listed = false
let script: Array<StubFrame> = []

const advanceScript = () => {
  const step = scriptStep(script)

  if (!step) {
    script = []

    return false
  }

  if (step.text !== undefined) {
    script = []

    reply(step.text)
  } else {
    const id = scriptCall(step.name, step.input)

    script.push({ type: 'assistant', content: [{ type: 'tool_use', id }] })
  }

  return true
}

const query = (blocks: ReadonlyArray<Json>) => {
  script = [...imported, { type: 'user', content: blocks }]

  if (advanceScript()) {
    return
  }

  const input = frameText(blocks) ?? imagesOnly(blocks)

  if (input === undefined) {
    return result('error_during_execution', 'Unrecognized user frame')
  }

  return input === 'import' ? reply(JSON.stringify(imported)) : run(input)
}

type ControlBody = NonNullable<Frame['response']>['response']

const acceptToolReply = (id: string, response: ControlBody) => {
  const body = response?.mcp_response?.result

  const content = body?.content ?? []
  const [item] = content

  record({ toolReply: id, content })

  if (script.length > 0) {
    script.push({ type: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] })

    return advanceScript()
  }

  advanceTools({
    id,
    value: item?.type === 'text' ? item.text : '',
    failed: body?.isError ?? false,
  })
}

const recordTools = (body: ControlBody) =>
  record({ tools: body?.mcp_response?.result?.tools ?? [] })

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

      for (const blocks of pending) {
        query(blocks)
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

  const tool = getOrUndefined(parseToolResult(blocks[0]))

  if (tool) {
    record({ importedToolResult: tool })
  }

  if (listed) {
    return query(blocks)
  }

  pending.push(blocks)
}

const importFrame = (frame: Frame) => {
  imported.push({ type: 'assistant', content: frame.message?.content ?? [] })
}

const interrupt = (requestId: string) => {
  record({ interrupt: true })

  emit({
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId },
  })

  return result('error_during_execution')
}

const initializedEmail = () => {
  const file = `${process.env.CLAUDE_CONFIG_DIR}/stub-email`

  return process.env.STUB_INITIALIZE_EMAIL ?? (existsSync(file) ? readFileSync(file, 'utf8') : '')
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
        models: [{ value: 'stub-alias', resolvedModel: 'stub-model' }],
        account: { email: initializedEmail() },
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

finish()
