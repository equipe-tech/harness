import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

import { Schema } from 'effect'

const mode = process.env.STUB_PROBE
const directory = process.env.CLAUDE_CONFIG_DIR
const log = process.env.STUB_LOG

if (!directory || !log) {
  process.exit(1)
}

const overrides = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_VERTEX',
]

const args = process.argv.slice(2)
const option = (name: string) => args[args.indexOf(name) + 1]

appendFileSync(
  log,
  JSON.stringify({
    directory,
    overrides: overrides.filter((name) => process.env[name]),
    settings: option('--settings'),
    sources: option('--setting-sources'),
    tools: option('--tools'),
    input: option('--input-format'),
    output: option('--output-format'),
    persistent: !args.includes('--no-session-persistence'),
    mcp:
      !args.includes('--strict-mcp-config') ||
      args.includes('--mcp-config') ||
      process.env.ENABLE_CLAUDEAI_MCP_SERVERS !== 'false',
  }) + '\n',
)

const decode = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal('control_request'),
      request_id: Schema.NonEmptyString,
      request: Schema.Struct({
        subtype: Schema.String,
        skip_behaviors: Schema.optionalKey(Schema.Boolean),
      }),
    }),
  ),
)

const reply = (response: Schema.Json) =>
  process.stdout.write(JSON.stringify({ type: 'control_response', response }) + '\n')

const models = [
  {
    value: 'opus',
    resolvedModel: 'claude-opus-5-6',
    supportedEffortLevels: ['high', 'low', 'secret', 'off'],
  },
  { value: 'claude-sonnet-5-6', supportedEffortLevels: ['medium'] },
  { value: 'claude-opus-4-7', supportedEffortLevels: ['low'] },
  { value: 'secret', supportedEffortLevels: ['high'] },
  null,
]

for await (const line of createInterface({ input: process.stdin })) {
  const { request_id, request } = decode(line)

  appendFileSync(log, JSON.stringify(request) + '\n')

  reply({ request_id: 'unrelated', subtype: 'error', error: '401 secret' })

  if (request.subtype === 'initialize' && mode === 'busy') {
    reply({ request_id, subtype: 'error', error: 'HTTP 429 secret' })
  } else if (request.subtype === 'initialize') {
    const email =
      mode === 'wrong'
        ? 'other@example.com'
        : readFileSync(`${directory}/stub-email`, 'utf8').trim()

    const organization = mode === 'org' ? 'Other Org' : 'Stub Org'

    const account = mode === 'unnamed' ? { email } : { email, organization }

    reply({ request_id, subtype: 'success', response: { models, account } })
  } else if (mode === 'limited') {
    reply({ request_id, subtype: 'error', error: 'HTTP 429 secret' })
  } else if (mode === 'broken') {
    process.stdout.write('secret\n')
  } else {
    if (mode === 'switch') {
      await Bun.write(`${directory}/stub-email`, 'other@example.com')
    }

    reply({
      request_id,
      subtype: 'success',
      response: {
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 0.4, resets_at: '2027-01-01T00:00:00Z' },
          seven_day: {
            utilization: 63,
            utilization_precise: 62.4,
            resets_at: '2027-01-01T01:00:00.123+01:00',
          },
          model_scoped: [
            { display_name: 'Fable', utilization: 100, resets_at: '2027-01-01T00:00:00Z' },
          ],
        },
      },
    })
  }
}
