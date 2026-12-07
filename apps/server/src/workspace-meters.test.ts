import { expect, test } from 'bun:test'

import { modelToolDefinitions } from '@harness/agent-loop/code-mode-tools'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { contextPercent, modelProvider, noMeterSources } from './workspace-meters.ts'
import type { MeterSources } from './workspace-meters.ts'

test('counts the delegate tool in the context estimate of a coordinator only', () => {
  const sources: MeterSources = {
    models: [
      {
        id: 'stub',
        name: 'Fixture',
        provider: 'Codex',
        thinkingLevels: ['low'],
        speeds: ['standard'],
        imageInput: false,
        contextWindow: 1024,
      },
    ],
    tools: { coordinator: modelToolDefinitions([], true), worker: modelToolDefinitions([]) },
    currentCodexAccount: Effect.succeed(undefined),
  }

  const history: ReadonlyArray<ThreadEvent> = [
    {
      _tag: 'ResponseEnded',
      runId: RunId.make('run'),
      responseId: ResponseId.make('response'),
      model: 'stub',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 0,
      sequence: 1,
      recordedAt: null,
    },
  ]

  const row = { model: 'stub', systemPrompt: '' }

  expect([
    contextPercent({ ...row, coordinator: null }, history, sources),
    contextPercent({ ...row, coordinator: ThreadId.make('coordinator') }, history, sources),
  ]).toEqual([68, 56])
})

test.each([
  ['opus', 'Claude'],
  ['haiku', 'Claude'],
  ['default', 'Claude'],
  ['claude-opus-4-8', 'Claude'],
  ['gpt-5.5', 'Codex'],
] as const)('attributes the retired model %s to %s', (model, provider) => {
  expect(modelProvider(noMeterSources, model)).toBe(provider)
})
