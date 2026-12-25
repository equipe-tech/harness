import type { ModelRequest, ThinkingLevel } from '@harness/agent-loop/model-provider'
import { Config } from 'effect'

import type { PromptCacheTtl } from './cli-protocol.ts'
import { mcpConfig } from './mcp-inband.ts'

const subscriptionOverrides = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'ANTHROPIC_AWS_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
]

const selectsShortTtl = (name: string) =>
  Config.String(name).pipe(
    Config.map((value) => value.trim() === '5m'),
    Config.withDefault(false),
  )

export const promptCacheTtl: Config.Config<PromptCacheTtl> = Config.all([
  Config.Boolean('FORCE_PROMPT_CACHING_5M').pipe(Config.orElse(() => Config.succeed(false))),
  selectsShortTtl('CLAUDE_CODE_PROMPT_CACHE_TTL'),
  selectsShortTtl('CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL'),
]).pipe(Config.map((selected) => (selected.includes(true) ? '5m' : '1h')))

export const launchEnvironment = (
  env: Readonly<Record<string, string | undefined>>,
  cacheTtl: PromptCacheTtl,
) => ({
  ...env,
  ...Object.fromEntries(subscriptionOverrides.map((name) => [name, undefined])),
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_CURRENT_DATE: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_MAX_RETRIES: '0',
  CLAUDE_CODE_RETRY_WATCHDOG: undefined,
  CLAUDE_CODE_EXTRA_BODY: undefined,
  CLAUDE_CODE_SIMPLE: undefined,
  CLAUDE_CODE_SAFE_MODE: undefined,
  CLAUDE_CODE_PROMPT_CACHE_TTL: cacheTtl,
  CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL: undefined,
  FORCE_PROMPT_CACHING_5M: undefined,
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  ENABLE_TOOL_SEARCH: 'false',
  DISABLE_AUTO_COMPACT: '1',
  DISABLE_COMPACT: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off',
  CLAUDE_CODE_SILENT_TURN_REMINDER: '0',
  MCP_TOOL_TIMEOUT: '3600000',
  MAX_MCP_OUTPUT_TOKENS: '999999999',
})

const budgets = { minimal: 1024, low: 2048, medium: 8192, high: 16_384, xhigh: 16_384, max: 16_384 }

const thinkingArgs = (level: ThinkingLevel): ReadonlyArray<string> =>
  level === 'off'
    ? ['--thinking', 'disabled']
    : [
        '--max-thinking-tokens',
        String(budgets[level]),
        '--effort',
        level === 'minimal' ? 'low' : level,
        '--thinking-display',
        'summarized',
      ]

const streamArguments = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--strict-mcp-config',
  '--setting-sources',
  '',
  '--disable-slash-commands',
  '--no-chrome',
  '--tools',
  '',
  '--no-session-persistence',
]

export const usageArguments = [
  ...streamArguments,
  '--settings',
  JSON.stringify({ disableAllHooks: true }),
]

export const launchArguments = (
  request: Pick<ModelRequest, 'model' | 'thinking'>,
  systemPromptFile: string,
): ReadonlyArray<string> => [
  ...streamArguments,
  '--include-partial-messages',
  '--model',
  request.model,
  '--permission-prompt-tool',
  'stdio',
  '--permission-mode',
  'default',
  '--session-id',
  crypto.randomUUID(),
  '--system-prompt-file',
  systemPromptFile,
  ...thinkingArgs(request.thinking),
  '--mcp-config',
  mcpConfig,
]

export const minimumCliVersion = '2.1.265'

export const readCliVersion = (output: string): string | undefined =>
  /^(\d{1,6}\.\d{1,6}\.\d{1,6})(?=\s|$)/.exec(output.trim())?.[1]

export const supportsStructuredImport = (version: string): boolean =>
  Bun.semver.satisfies(version, '>=2.1.292')
