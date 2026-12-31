import { expect, test } from 'bun:test'

import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import { contextMeter, modelProvider, noMeterSources } from './workspace-meters.ts'
import type { MeterSources } from './workspace-meters.ts'

test('reads Claude meters for saved aliases even without a model catalog', () => {
  expect(modelProvider(noMeterSources, 'sonnet')).toBe('Claude')
  expect(modelProvider(noMeterSources, 'default')).toBe('Claude')
  expect(modelProvider(noMeterSources, 'gpt-6-luna')).toBe('Codex')
})

const stubModel: MeterSources['models'][number] = {
  id: 'stub',
  name: 'Fixture',
  provider: 'Codex',
  thinkingLevels: ['low'],
  speeds: ['standard'],
  imageInput: false,
  contextWindow: 2048,
}

const historyOf = (model: string, cacheRead = 0): ReadonlyArray<ThreadEvent> => [
  {
    _tag: 'ResponseEnded',
    runId: RunId.make('run'),
    responseId: ResponseId.make('response'),
    model,
    usage: { input: 0, output: 0, cacheRead, cacheWrite: 0 },
    promptCharacters: 0,
    sequence: 1,
    recordedAt: null,
  },
]

test('counts only the read-only tools in the context estimate of a read-only worker', () => {
  const unlisted = { name: 'unlisted', description: 'x'.repeat(400), inputSchema: {} }

  const sources = {
    ...noMeterSources,
    models: [stubModel],
    tools: { coordinator: [], worker: [unlisted], readOnlyWorker: [] },
  }

  const row = { model: 'stub', systemPrompt: '', coordinator: ThreadId.make('coordinator') }

  const tokens = (readOnly: boolean) =>
    contextMeter({ ...row, readOnly }, historyOf('stub'), sources)?.contextSize.tokens

  expect([tokens(false), tokens(true)]).toEqual([115, 1])
})

test('measures the context of a large-window model against its compaction window', () => {
  const models = [
    { ...stubModel, id: 'large', provider: 'Claude' as const, contextWindow: 1_000_000 },
  ]

  expect(
    contextMeter(
      { model: 'large', systemPrompt: '', coordinator: null },
      historyOf('large', 250_000),
      { ...noMeterSources, models },
    ),
  ).toEqual({ context: 50, contextSize: { tokens: 250_003, window: 500_000 } })
})
