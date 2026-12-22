import { beforeAll, expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import { Effect, Layer } from 'effect'

import {
  stubLayer,
  withStubLog,
} from '../../../packages/provider-claude/src/provider-claude.fixture.ts'
import { accountKey } from '../../../packages/provider-claude/src/recorded-account.ts'
import {
  addAccount,
  backendLayer,
  execute,
  message,
  requestJson,
  sse,
  terminal,
  text,
} from '../../../packages/provider-codex/src/provider-codex.fixture.ts'
import { makeWorkspaceNaming } from './workspace-name-generation.ts'

const claudeScenario = () =>
  withStubLog(async (log) => {
    const cwd = dirname(log)
    const root = join(cwd, 'accounts')
    const work = join(root, 'work')
    const cli = join(cwd, 'cli')
    const email = 'work@example.com'

    await Bun.write(join(cli, 'stub-email'), 'personal@example.com')

    await Bun.write(join(work, 'stub-email'), email)

    const suggest = makeWorkspaceNaming(() =>
      stubLayer({
        cwd,
        accountsDirectory: root,
        env: { CLAUDE_CONFIG_DIR: cli, STUB_LOG: log },
      }),
    )

    const request = {
      kind: 'branch',
      cwd,
      model: 'claude-sonnet-5-5',
      account: accountKey(email, 'stub-org'),
    } as const

    const results = await Effect.all({
      name: suggest({ ...request, text: '{"name":"feat/add-search"}' }),
      attemptedRead: suggest({ ...request, text: 'exec-read' }),
    }).pipe(Effect.timeout('30 seconds'), Effect.runPromise)

    return { ...results, work }
  })

let claude: Awaited<ReturnType<typeof claudeScenario>>

beforeAll(async () => {
  claude = await claudeScenario()
})

test('decodes Claude CLI output from the selected configuration with neither built-in nor MCP tools', () => {
  expect(claude.output.name).toBe('feat/add-search')
  expect(claude.log).toContain(`"configDirectory":"${claude.output.work}"`)
  expect(claude.log).toContain('"--tools",""')
  expect(claude.log).toContain('"--strict-mcp-config"')
  expect(claude.log).toContain('{"tools":[]}')
})

test('does not supply a tool result when the Claude stream asks to read a file', () => {
  expect(claude.output.attemptedRead).toBeNull()
  expect(claude.log).not.toContain('"toolReply":')
})

test('decodes Codex SSE and sends the request with no tools under the selected non-default account', async () => {
  const wire: Array<{ readonly account: string | null; readonly body: unknown }> = []
  const json = '{"name":"docs/thread-naming"}'

  const backend = backendLayer((incoming) =>
    Effect.gen(function* () {
      wire.push({
        account: incoming.headers.get('chatgpt-account-id'),
        body: yield* requestJson(incoming),
      })

      return sse(text(json) + message(json) + terminal)
    }),
  )

  const suggest = makeWorkspaceNaming(() =>
    Layer.effect(ModelProvider, addAccount('acct-work').pipe(Effect.andThen(ModelProvider))).pipe(
      Layer.provide(backend),
    ),
  )

  const name = await execute(
    suggest({
      kind: 'branch',
      cwd: '/project',
      text: 'Documentar nomes de threads',
      model: 'gpt-6-luna',
      account: 'acct-work',
    }),
  )

  expect(name).toBe('docs/thread-naming')
  expect(wire).toMatchObject([{ account: 'acct-work', body: { model: 'gpt-6-luna', tools: [] } }])
})
