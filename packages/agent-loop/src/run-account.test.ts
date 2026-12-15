import { expect, test } from 'bun:test'

import { Effect, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import type { ModelCapability, ModelProvider } from './model-provider.ts'
import { QuotaLedger } from './quota-ledger.ts'
import { makeAccountChoice } from './run-account.ts'

const model: ModelCapability = {
  id: 'claude-sonnet-5-5',
  name: 'Sonnet',
  provider: 'Claude',
  thinkingLevels: ['low'],
  speeds: ['standard'],
  imageInput: false,
  contextWindow: 1024,
}

const provider: ModelProvider['Service'] = {
  models: [model],
  stream: () => Stream.empty,
  accounts: () =>
    Effect.succeed([
      { provider: 'Codex', id: 'other', label: 'Other' },
      ...['global', 'backup', 'spare', 'preferred'].map((id) => ({
        provider: model.provider,
        id,
        label: id,
      })),
    ]),
}

test('uses model-specific limits for both preferred and untried fallback accounts', async () => {
  const choices = await Effect.gen(function* () {
    const ledger = yield* QuotaLedger
    const accounts = makeAccountChoice(provider, ledger, Option.some(model), 'preferred')
    const full = { provider: 'Claude', usedPercent: 100, observedAt: 0, resetsAt: 1000 }

    yield* ledger.observe({ ...full, account: 'global', window: 'five_hour' })

    yield* ledger.observe({ ...full, account: 'preferred', window: 'seven_day_opus' })

    yield* ledger.observe({ ...full, account: 'backup', window: 'seven_day_fable' })

    const initial = yield* accounts.initial
    const fallback = yield* accounts.fallback(new Set(['preferred']))

    yield* ledger.observe({ ...full, account: 'backup', window: 'seven_day_sonnet' })

    yield* ledger.observe({ ...full, account: 'preferred', window: 'seven_day_sonnet' })

    const nextRun = yield* accounts.initial
    const remaining = yield* accounts.fallback(new Set(['preferred', 'spare']))
    const exhausted = yield* accounts.fallback(new Set(['preferred', 'spare', 'global', 'backup']))

    return { initial, fallback, nextRun, remaining, exhausted }
  }).pipe(Effect.provide([QuotaLedger.sqlite(':memory:'), TestClock.layer()]), Effect.runPromise)

  expect(choices).toEqual({
    initial: 'preferred',
    fallback: 'backup',
    nextRun: 'spare',
    remaining: 'global',
    exhausted: undefined,
  })
})
