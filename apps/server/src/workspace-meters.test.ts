import { expect, test } from 'bun:test'

import { codeModeCatalog } from '@harness/agent-loop/code-mode-tools'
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

const stubModels: MeterSources['models'] = [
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

const stubHistory: ReadonlyArray<ThreadEvent> = [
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

test('counts the delegate tool in the context estimate of a coordinator only', () => {
  const sources = { ...noMeterSources, models: stubModels, tools: codeModeCatalog([], stubModels) }

  const row = { model: 'stub', systemPrompt: '' }

  expect([
    contextMeter({ ...row, coordinator: null }, stubHistory, sources)?.context,
    contextMeter({ ...row, coordinator: ThreadId.make('coordinator') }, stubHistory, sources)
      ?.context,
  ]).toEqual([58, 34])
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

test('counts recall guidance in a compacted thread with the tool installed', () => {
  const history: ReadonlyArray<ThreadEvent> = [
    ...stubHistory,
    {
      _tag: 'HistoryCompacted',
      runId: RunId.make('run'),
      firstKept: 1,
      summary: 'Stored excerpts',
      reason: 'Trigger',
      dropped: 0,
      excerpts: [],
      sequence: 2,
      recordedAt: null,
    },
  ]

  const row = { model: 'stub', systemPrompt: 'Base prompt', coordinator: null }

  const tools = codeModeCatalog([{ name: 'recall', description: 'Recall', inputSchema: {} }])

  const tokens = (hasRecall: boolean) =>
    contextMeter(row, history, {
      ...noMeterSources,
      models: stubModels,
      tools: { ...tools, hasRecall },
    })?.contextSize.tokens ?? 0

  expect(tokens(tools.hasRecall) - tokens(false)).toBe(101)
})
