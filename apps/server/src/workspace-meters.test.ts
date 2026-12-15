import { expect, test } from 'bun:test'

import { modelToolDefinitions } from '@harness/agent-loop/code-mode-tools'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { contextMeter, modelProvider, noMeterSources } from './workspace-meters.ts'
import type { MeterSources } from './workspace-meters.ts'

test('reads Claude meters for saved aliases even without a model catalog', () => {
  expect(modelProvider(noMeterSources, 'sonnet')).toBe('Claude')
  expect(modelProvider(noMeterSources, 'default')).toBe('Claude')
  expect(modelProvider(noMeterSources, 'gpt-6-luna')).toBe('Codex')
})

test('counts the delegate tool in the context estimate of a coordinator only', () => {
  const models: MeterSources['models'] = [
    {
      id: 'stub',
      name: 'Fixture',
      provider: 'Codex',
      thinkingLevels: ['low'],
      speeds: ['standard'],
      imageInput: false,
      contextWindow: 2048,
    },
  ]

  const sources: MeterSources = {
    models,
    tools: { coordinator: modelToolDefinitions([], models), worker: modelToolDefinitions([]) },
    accounts: Effect.succeed([]),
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
    contextMeter({ ...row, coordinator: null }, history, sources)?.context,
    contextMeter({ ...row, coordinator: ThreadId.make('coordinator') }, history, sources)?.context,
  ]).toEqual([61, 37])
})

test('measures the context of a large-window model against its compaction window', () => {
  const models: MeterSources['models'] = [
    {
      id: 'large',
      name: 'Fixture',
      provider: 'Claude',
      thinkingLevels: ['low'],
      speeds: ['standard'],
      imageInput: false,
      contextWindow: 1_000_000,
    },
  ]

  const sources: MeterSources = {
    models,
    tools: { coordinator: [], worker: [] },
    accounts: Effect.succeed([]),
  }

  const history: ReadonlyArray<ThreadEvent> = [
    {
      _tag: 'ResponseEnded',
      runId: RunId.make('run'),
      responseId: ResponseId.make('response'),
      model: 'large',
      usage: { input: 0, output: 0, cacheRead: 250_000, cacheWrite: 0 },
      promptCharacters: 0,
      sequence: 1,
      recordedAt: null,
    },
  ]

  expect(
    contextMeter({ model: 'large', systemPrompt: '', coordinator: null }, history, sources),
  ).toEqual({ context: 50, contextSize: { tokens: 250_003, window: 500_000 } })
})
