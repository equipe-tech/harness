import { tmpdir } from 'node:os'

import { BunServices } from '@effect/platform-bun'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { ConfigProvider, Effect, FileSystem, Option, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { importHistory } from '../src/claude-episode.ts'
import { promptCacheTtl, supportsStructuredImport } from '../src/claude-launch.ts'
import { checkCli, startProcess } from '../src/claude-process.ts'
import { makeToolAliases } from '../src/mcp-inband.ts'
import { makeExchange } from '../src/tool-exchange.ts'

const heldAnswer = 'I will remember the word cobalt.'

const request: ModelRequest = {
  threadId: ThreadId.make('import-cache-probe'),
  runId: RunId.make('import-cache-probe'),
  responseId: ResponseId.make(crypto.randomUUID()),
  account: Option.none(),
  systemPrompt: 'Answer in one word.',
  model: 'claude-haiku-4-5-20251001',
  thinking: 'off',
  speed: 'standard',
  tools: [],
  messages: [
    { _tag: 'UserMessage', text: 'Remember the word cobalt.' },
    {
      _tag: 'ModelResponse',
      responseId: ResponseId.make('held-response'),
      items: [{ _tag: 'AssistantText', text: heldAnswer }],
    },
    { _tag: 'UserMessage', text: 'Which word did I ask you to remember?' },
  ],
}

const cases = {
  default: {},
  'five-minutes': { FORCE_PROMPT_CACHING_5M: '1' },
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

const verdict = (
  imported: string,
  first: Schema.Json | undefined,
  markers: ReadonlyArray<Marker>,
  cacheTtl: string,
) => {
  if (imported !== 'Imported') {
    return `The CLI did not import the history (${imported}).`
  }

  if (first === undefined) {
    return 'No model request reached the loopback server.'
  }

  if (markers.find((marker) => marker.text === heldAnswer)?.ttl !== cacheTtl) {
    return `The held answer does not carry a ${cacheTtl} marker.`
  }

  if (markers.some((marker) => marker.ttl !== cacheTtl)) {
    return 'The request mixes prompt cache TTLs.'
  }

  return markers.length > 4 ? 'The request has more than 4 cache markers.' : undefined
}

const loopback = Effect.acquireRelease(
  Effect.sync(() => {
    const bodies: Array<Schema.Json> = []

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (incoming) => {
        if (new URL(incoming.url).pathname !== '/v1/messages') {
          return new Response(null, { status: 404 })
        }

        bodies.push(decodeBody(await incoming.json()))

        return Response.json(
          { type: 'error', error: { type: 'invalid_request_error', message: 'probe stop' } },
          { status: 400 },
        )
      },
    })

    return { origin: server.url.origin, bodies, server }
  }),
  ({ server }) => Effect.promise(() => server.stop(true)),
)

const observe = Effect.fnUntraced(function* (name: string, env: Record<string, string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const scope = yield* Effect.scope
  const { origin, bodies } = yield* loopback
  const cacheTtl = yield* promptCacheTtl.parse(ConfigProvider.fromEnvRecord(env))

  const command = {
    command: 'env',
    args: [
      '-u',
      'CLAUDE_CODE_OAUTH_TOKEN',
      `ANTHROPIC_BASE_URL=${origin}`,
      'ANTHROPIC_API_KEY=sk-ant-probe-not-a-real-key',
      'NO_PROXY=127.0.0.1',
      'no_proxy=127.0.0.1',
      'claude',
    ],
    cwd: tmpdir(),
    env,
    cacheTtl,
  }

  const version = yield* checkCli(spawner, command)

  if (!supportsStructuredImport(version)) {
    return { case: name, version, invalid: 'This CLI does not support structured import.' }
  }

  const child = yield* startProcess(spawner, fs, scope, command, request)
  const aliases = yield* makeToolAliases(request.tools)
  const exchange = makeExchange(child, aliases)

  const imported = yield* importHistory(child, exchange, request, aliases, cacheTtl, Effect.void)

  while (imported === 'Imported') {
    const message = yield* child.read

    if (message.type === 'control_request') {
      yield* exchange.control(message)
    } else if (message.type === 'result') {
      break
    }
  }

  yield* child.retire

  const [first] = bodies
  const markers = findMarkers(first, '')
  const held = markers.find((marker) => marker.text === heldAnswer)
  const invalid = verdict(imported, first, markers, cacheTtl)

  return { case: name, version, cacheTtl, requests: bodies.length, held, markers, invalid }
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
