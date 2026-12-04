import { tmpdir } from 'node:os'

import { Option, Schema } from 'effect'

import { isContextOverflowText, isCreditsRejectionText } from '../src/claude-episode.ts'

const model = 'claude-haiku-4-5-20251001'
const reset = String(Math.floor(Date.now() / 1000) + 7200)

const apiError =
  (status: number, type: string, message: string, headers: Record<string, string> = {}) =>
  () =>
    Response.json({ type: 'error', error: { type, message } }, { status, headers })

const malformedStream = () => {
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
    { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
  ]

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

type Probe =
  | { readonly response: () => Response; readonly subscription?: true }
  | 'dead-proxy'
  | 'unknown-model'

const cases = {
  'usage-limit': {
    subscription: true,
    response: apiError(429, 'rate_limit_error', 'Account rate limit reached.', {
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-reset': reset,
      'anthropic-ratelimit-unified-representative-claim': 'five_hour',
      'anthropic-ratelimit-unified-5h-status': 'rejected',
      'anthropic-ratelimit-unified-5h-reset': reset,
      'anthropic-ratelimit-unified-overage-status': 'rejected',
      'anthropic-ratelimit-unified-overage-disabled-reason': 'org_level_disabled',
      'retry-after': '7200',
    }),
  },
  'rate-limit': {
    subscription: true,
    response: apiError(429, 'rate_limit_error', 'Rate limited', { 'retry-after': '5' }),
  },
  'api-key-rate-limit': {
    response: apiError(429, 'rate_limit_error', 'Rate limited', { 'retry-after': '7' }),
  },
  overloaded: { response: apiError(529, 'overloaded_error', 'Overloaded') },
  'internal-error': { response: apiError(500, 'api_error', 'Internal server error') },
  'empty-500': { response: () => new Response(null, { status: 500 }) },
  'auth-failed': { response: apiError(401, 'authentication_error', 'Invalid API key') },
  'subscription-auth-failed': {
    subscription: true,
    response: apiError(401, 'authentication_error', 'OAuth token has expired.'),
  },
  'permission-denied': { response: apiError(403, 'permission_error', 'Access denied') },
  'not-found': { response: apiError(404, 'not_found_error', 'model: claude-nope') },
  'invalid-request': {
    response: apiError(400, 'invalid_request_error', 'messages: field required'),
  },
  'prompt-too-long': {
    response: apiError(
      400,
      'invalid_request_error',
      'prompt is too long: 250000 tokens > 200000 maximum',
    ),
  },
  'request-too-large': {
    response: apiError(413, 'request_too_large', 'Request exceeds the maximum number of bytes.'),
  },
  'malformed-stream': { response: malformedStream },
  'dead-proxy': 'dead-proxy',
  'unknown-model': 'unknown-model',
} satisfies Record<string, Probe>

const baseEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_TOKEN$)/.test(name),
    ),
  ),
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_MAX_RETRIES: '0',
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  ENABLE_TOOL_SEARCH: 'false',
}

const resultField = Schema.optionalKey(Schema.Json)

const ProbeResult = Schema.Struct({
  type: Schema.Literal('result'),
  subtype: resultField,
  is_error: resultField,
  terminal_reason: resultField,
  api_error: resultField,
  api_error_status: resultField,
  api_error_type: resultField,
  result: resultField,
  error: resultField,
  errors: resultField,
  retry_after: resultField,
})

const decodeResult = Schema.decodeOption(Schema.fromJsonString(ProbeResult))

const isErrorList = Schema.is(Schema.Array(Schema.Json))

const describeResult = ({ error, errors, ...result }: typeof ProbeResult.Type) => {
  const details = [error, ...(isErrorList(errors) ? errors : [])]

  return {
    ...result,
    errorSignals: {
      contextOverflow: details.some(isContextOverflowText),
      creditsRejected: details.some(isCreditsRejectionText),
    },
  }
}

const observeResult = async (
  name: string,
  requestedModel: string,
  overrides: Record<string, string>,
  countRequests?: () => number,
) => {
  const child = Bun.spawn({
    cmd: [
      'claude',
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      requestedModel,
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--disable-slash-commands',
      '--tools',
      '',
      '--no-session-persistence',
      'Reply with the single word ok.',
    ],
    cwd: tmpdir(),
    env: { ...baseEnv, ...overrides },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 90_000,
    killSignal: 'SIGKILL',
  })

  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ])

  const result = stdout
    .split('\n')
    .map((line) => decodeResult(line))
    .find(Option.isSome)?.value

  const requests = countRequests?.()
  const invalid = requests === 0 ? 'No model request reached the loopback fixture.' : undefined

  if (invalid) {
    process.exitCode = 1
  }

  await Bun.write(
    Bun.stdout,
    `${JSON.stringify({
      case: name,
      exit,
      requests,
      invalid,
      result: result ? describeResult(result) : undefined,
      stderr: !result || invalid ? stderr.trim().slice(0, 400) : undefined,
    })}\n`,
  )
}

const observe = async (name: string, probe: Probe) => {
  if (probe === 'unknown-model') {
    return observeResult(name, 'claude-model-that-does-not-exist-9', {})
  }

  if (probe === 'dead-proxy') {
    const proxy = 'http://127.0.0.1:9'

    return observeResult(name, model, {
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      NO_PROXY: '',
      no_proxy: '',
    })
  }

  let requests = 0

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      if (new URL(request.url).pathname !== '/v1/messages') {
        return new Response(null, { status: 404 })
      }

      requests += 1

      return probe.response()
    },
  })

  try {
    await observeResult(
      name,
      model,
      {
        ANTHROPIC_BASE_URL: server.url.origin,
        NO_PROXY: '127.0.0.1',
        no_proxy: '127.0.0.1',
        ...(probe.subscription
          ? { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-probe-not-a-real-token' }
          : { ANTHROPIC_API_KEY: 'sk-ant-probe-not-a-real-key' }),
      },
      () => requests,
    )
  } finally {
    await server.stop(true)
  }
}

const only = process.argv[2]

const selected = Object.entries(cases).filter(([name, probe]) =>
  only === undefined ? typeof probe !== 'string' : name === only,
)

if (selected.length === 0) {
  throw new Error(`Unknown probe case. Choose one of: ${Object.keys(cases).join(', ')}`)
}

for (const [name, probe] of selected) {
  await observe(name, probe)
}
