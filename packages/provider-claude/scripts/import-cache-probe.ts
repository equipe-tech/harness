import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ResponseItem } from '@harness/agent-loop/thread-projections'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { ConfigProvider, Effect, FileSystem, Option, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { importHistory } from '../src/claude-episode.ts'
import { promptCacheTtl, supportsStructuredImport } from '../src/claude-launch.ts'
import { checkCli, startProcess } from '../src/claude-process.ts'
import { makeToolAliases } from '../src/mcp-inband.ts'
import { makeExchange } from '../src/tool-exchange.ts'

const heldQuestion = 'Remember the word cobalt.'
const heldAnswer = 'I will remember the word cobalt.'
const model = 'claude-haiku-4-5-20251001'
const apiKey = 'sk-ant-probe-not-a-real-key'
const markerLimit = 4

const signedThinking = {
  _tag: 'Reasoning',
  text: 'Synthetic thinking.',
  signature: { model, value: 'probe-signature' },
} satisfies ResponseItem

const makeRequest = (secondMarker: boolean): ModelRequest => ({
  threadId: ThreadId.make('import-cache-probe'),
  runId: RunId.make('import-cache-probe'),
  responseId: ResponseId.make(crypto.randomUUID()),
  account: Option.none(),
  systemPrompt: 'Answer in one word.',
  model,
  thinking: secondMarker ? 'medium' : 'off',
  speed: 'standard',
  tools: [],
  messages: [
    { _tag: 'UserMessage', attachments: [], mentions: [], text: heldQuestion },
    {
      _tag: 'ModelResponse',
      responseId: ResponseId.make('held-response'),
      items: [
        { _tag: 'AssistantText', text: heldAnswer },
        ...(secondMarker ? [signedThinking] : []),
      ],
    },
    {
      _tag: 'UserMessage',
      attachments: [],
      mentions: [],
      text: 'Which word did I ask you to remember?',
    },
  ],
})

const cases = {
  default: {},
  'five-minutes': { FORCE_PROMPT_CACHING_5M: '1' },
  'second-message-marker': {
    CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF: '1',
    _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: '1',
  },
} satisfies Record<string, Record<string, string>>

type Marker = { readonly path: string; readonly ttl: string; readonly text: string | undefined }

const isList = Schema.is(Schema.Array(Schema.Json))
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Json))
const decodeBody = Schema.decodeUnknownSync(Schema.Json)

const findMarkers = (value: Schema.Json | undefined, path: string): ReadonlyArray<Marker> => {
  if (isList(value)) {
    return value.flatMap((item, index) => findMarkers(item, `${path}[${index}]`))
  }

  if (!isRecord(value)) {
    return []
  }

  const control = value.cache_control
  const ttl = isRecord(control) && typeof control.ttl === 'string' ? control.ttl : '5m'
  const text = typeof value.text === 'string' ? value.text : undefined
  const own = control === undefined ? [] : [{ path: path || '.', ttl, text }]

  return [
    ...own,
    ...Object.entries(value).flatMap(([key, child]) =>
      key === 'cache_control' ? [] : findMarkers(child, path ? `${path}.${key}` : key),
    ),
  ]
}

const success = () => {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_probe',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Cobalt' } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ]

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

type InspectedModelCall = {
  readonly markers: ReadonlyArray<Marker>
  readonly heldAnswerMarker: string | undefined
  readonly status: 200 | 400
}

type ModelCall = { readonly msSinceFirstRequest: number } & (
  | InspectedModelCall
  | { readonly status: 401 }
)

const replayedAnswer = (body: Schema.Json) =>
  isRecord(body) &&
  isList(body.messages) &&
  body.messages.some(
    (message) =>
      isRecord(message) &&
      message.role === 'assistant' &&
      isList(message.content) &&
      message.content.some((block) => isRecord(block) && block.text === heldAnswer),
  )

const recoveryFailure = (first: ModelCall | undefined, last: InspectedModelCall) => {
  if (
    first?.status !== 400 ||
    first.markers.length !== markerLimit + 1 ||
    first.heldAnswerMarker !== last.heldAnswerMarker ||
    !first.markers.some(({ text }) => text === heldQuestion)
  ) {
    return `The first model request did not overflow the ${markerLimit}-marker limit with both held history markers.`
  }

  if (
    last.markers.length !== markerLimit ||
    last.markers.some(({ text }) => text === heldQuestion)
  ) {
    return `The final model request did not recover to ${markerLimit} markers without the held user question marker.`
  }
}

const verdict = (
  imported: string,
  calls: ReadonlyArray<ModelCall>,
  completed: boolean,
  cacheTtl: string,
  secondMarker: boolean,
) => {
  if (imported !== 'Imported') {
    return `The CLI did not import the history (${imported}).`
  }

  const last = calls.at(-1)

  if (!last) {
    return 'No model request reached the loopback server.'
  }

  if (last.status === 401) {
    return 'The loopback server rejected the API key (HTTP 401).'
  }

  if (last.status !== 200) {
    return `The CLI did not finish within the ${markerLimit}-marker limit.`
  }

  if (!last.heldAnswerMarker) {
    return 'The final model request did not mark the held assistant answer.'
  }

  if (last.markers.some(({ ttl }) => ttl !== cacheTtl)) {
    return `The CLI did not use the ${cacheTtl} prompt cache TTL.`
  }

  if (!completed) {
    return 'The CLI did not complete the imported request.'
  }

  return secondMarker ? recoveryFailure(calls[0], last) : undefined
}

const loopback = Effect.acquireRelease(
  Effect.sync(() => {
    const calls: Array<ModelCall> = []

    let firstRequestAt: number | undefined

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (incoming) => {
        if (new URL(incoming.url).pathname !== '/v1/messages') {
          return new Response(null, { status: 404 })
        }

        const receivedAt = performance.now()

        firstRequestAt ??= receivedAt

        const msSinceFirstRequest = Math.round(receivedAt - firstRequestAt)

        if (incoming.headers.get('x-api-key') !== apiKey) {
          calls.push({ status: 401, msSinceFirstRequest })

          return new Response(null, { status: 401 })
        }

        const body = decodeBody(await incoming.json())

        const markers = findMarkers(body, '')
        const status = markers.length > markerLimit ? 400 : 200

        calls.push({
          markers,
          heldAnswerMarker: replayedAnswer(body)
            ? markers.find(({ text }) => text === heldAnswer)?.path
            : undefined,
          msSinceFirstRequest,
          status,
        })

        return status === 200
          ? success()
          : Response.json(
              {
                type: 'error',
                error: {
                  type: 'invalid_request_error',
                  message: `A maximum of ${markerLimit} blocks with cache_control may be provided. Found ${markers.length}.`,
                },
              },
              { status },
            )
      },
    })

    return { origin: server.url.origin, calls, server }
  }),
  ({ server }) => Effect.promise(() => server.stop(true)),
)

const observe = Effect.fnUntraced(function* (name: string, env: Record<string, string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const scope = yield* Effect.scope
  const { origin, calls } = yield* loopback
  const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-claude-probe-' })
  const cacheTtl = yield* promptCacheTtl.parse(ConfigProvider.fromEnvRecord(env))
  const secondMarker = name === 'second-message-marker'
  const request = makeRequest(secondMarker)

  if (secondMarker) {
    yield* fs.writeFileString(
      join(configDir, '.claude.json'),
      JSON.stringify({
        cachedFeatureFlags: { tengu_basalt_spur: true },
        cachedFeatureFlagsAt: Date.now(),
      }),
    )
  }

  const command = {
    command: 'env',
    args: [
      '-u',
      'CLAUDE_CODE_OAUTH_TOKEN',
      '-u',
      'ANTHROPIC_AUTH_TOKEN',
      '-u',
      'ANTHROPIC_UNIX_SOCKET',
      `ANTHROPIC_BASE_URL=${origin}`,
      `ANTHROPIC_API_KEY=${apiKey}`,
      'claude',
    ],
    cwd: configDir,
    env: {
      ...env,
      HOME: configDir,
      CLAUDE_CONFIG_DIR: configDir,
      HTTP_PROXY: origin,
      HTTPS_PROXY: origin,
      http_proxy: origin,
      https_proxy: origin,
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
    },
    cacheTtl,
  }

  const version = yield* checkCli(spawner, command)

  if (!supportsStructuredImport(version)) {
    return { case: name, version, invalid: 'This CLI does not support structured import.' }
  }

  const child = yield* startProcess(spawner, fs, scope, command, request)
  const aliases = yield* makeToolAliases(request.tools)
  const exchange = makeExchange(child, aliases)

  const { _tag: imported } = yield* importHistory(
    child,
    exchange,
    request,
    aliases,
    cacheTtl,
    Effect.void,
    () => '',
  )

  let completed = false
  let cliStatus: number | undefined

  while (imported === 'Imported') {
    const message = yield* child.read

    if (message.type === 'control_request') {
      yield* exchange.control(message)
    } else if (message.type === 'result') {
      completed = !message.is_error && message.subtype === 'success' && message.result === 'Cobalt'

      cliStatus = message.api_error_status ?? undefined

      break
    }
  }

  yield* child.retire

  const invalid = verdict(imported, calls, completed, cacheTtl, secondMarker)

  return {
    case: name,
    version,
    cacheTtl,
    requests: calls.map((call) => {
      const { status, msSinceFirstRequest } = call

      return status === 401
        ? { status, msSinceFirstRequest }
        : {
            cacheMarkers: call.markers.length,
            status,
            msSinceFirstRequest,
            markerPaths: call.markers.map(({ path }) => path),
            heldAnswerMarker: call.heldAnswerMarker,
          }
    }),
    cliStatus,
    completed,
    invalid,
  }
}, Effect.scoped)

const only = process.argv[2]

const selected = Object.entries(cases).filter(([name]) => only === undefined || name === only)

if (selected.length === 0) {
  throw new Error(`Unknown probe case. Choose one of: ${Object.keys(cases).join(', ')}`)
}

for (const [name, env] of selected) {
  const report = await Effect.runPromise(
    observe(name, env).pipe(Effect.provide(BunServices.layer), Effect.timeout('2 minutes')),
  )

  if (report.invalid) {
    process.exitCode = 1
  }

  await Bun.write(Bun.stdout, `${JSON.stringify(report)}\n`)
}
