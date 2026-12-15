import { expect, test } from 'bun:test'

import type { AccountUsage } from '@harness/contracts/provider-account'
import { AsyncResult } from 'effect/reactivity'

import { quotaTime } from '../settings/quota-window.ts'
import { availabilitySummary, pickerAccounts } from './model-accounts.ts'
import { chosenModel } from './model-settings.ts'
import { modelSettings } from './new-chat-state.ts'

const work = { provider: 'Claude', id: 'same', label: 'Work' } as const
const personal = { provider: 'Claude', id: 'personal', label: 'Personal' } as const

const sonnet = {
  provider: 'Claude',
  id: 'sonnet',
  name: 'Sonnet',
  thinkingLevels: ['low', 'medium', 'high'],
  speeds: ['standard'],
} as const

const models = [sonnet, { ...sonnet, id: 'opus', name: 'Opus' }]
const defaults = { model: 'sonnet', thinking: 'high', speed: 'standard' }

const reports: ReadonlyArray<AccountUsage> = [
  {
    ...work,
    provider: 'Codex',
    windows: [{ window: 300, observedAt: 10, resetsAt: 30, usedPercent: 100 }],
  },
  {
    ...work,
    windows: [
      { window: 'seven_day_opus', observedAt: 10, resetsAt: 30, usedPercent: 100 },
      { window: 'five_hour', observedAt: 10, resetsAt: 20, usedPercent: 100 },
      { window: 'seven_day', observedAt: 10, resetsAt: 30, usedPercent: 25 },
    ],
    health: {
      status: 'Ready',
      checkedAt: 10,
      models: [
        { id: 'sonnet', thinkingLevels: ['medium', 'extra', 'low'] },
        { id: 'retired', thinkingLevels: ['high'] },
      ],
    },
  },
  {
    ...personal,
    windows: [{ window: 300, observedAt: 10, resetsAt: 30, usedPercent: 47 }],
  },
]

const catalog = (waiting: boolean) => ({
  ...defaults,
  host: 'fixture',
  projects: [],
  quotas: {},
  models,
  accounts: pickerAccounts(
    [work, personal],
    AsyncResult.success(
      { accounts: reports },
      {
        timestamp: 20,
        waiting,
      },
    ),
  ),
})

test('automatic skips only accounts exhausted for the chosen model and never pins a fallback', () => {
  const data = catalog(false)
  const opus = chosenModel(models, defaults, { ...defaults, model: 'opus' }, data.accounts)
  const selected = chosenModel(models, defaults, null, data.accounts)

  expect(modelSettings(data, opus).meters?.quota.usedPercent).toBe(47)
  expect(opus.account).toBeNull()
  expect(modelSettings(data, selected).meters?.quota.usedPercent).toBe(25)
  expect(selected.account).toBeNull()
})

test('limits the selected account to common levels in catalog order without reviving retired models', () => {
  const { accounts } = catalog(false)
  const selected = chosenModel(models, defaults, { ...defaults, account: 'same' }, accounts)
  const retired = chosenModel(models, { ...defaults, model: 'retired' }, null, accounts)

  expect(selected.choice?.thinkingLevels).toEqual(['low', 'medium'])
  expect(selected.thinking).toBe('low')
  expect(retired.choice).toBeUndefined()
  expect(retired.model).toBe('retired')
})

test('ignores pending usage instead of applying the last account report', () => {
  const data = catalog(true)
  const selected = chosenModel(models, defaults, { ...defaults, account: 'same' }, data.accounts)

  expect(selected.thinking).toBe('high')
  expect(modelSettings(data, selected).meters).toBeUndefined()
})

test('a signed-out account cannot contribute stale quota or capabilities to automatic or a saved pick', () => {
  const accounts = pickerAccounts(
    [work, personal],
    AsyncResult.success(
      {
        accounts: [
          {
            ...work,
            windows: [{ window: 300, observedAt: 10, resetsAt: 30, usedPercent: 95 }],
            health: {
              status: 'SignedOut',
              checkedAt: 20,
              models: [{ id: 'sonnet', thinkingLevels: ['low'] }],
            },
          },
          {
            ...personal,
            windows: [{ window: 300, observedAt: 10, resetsAt: 30, usedPercent: 47 }],
          },
        ],
      },
      { timestamp: 20 },
    ),
  )

  const data = { ...catalog(false), accounts }
  const automatic = chosenModel(models, defaults, null, accounts)
  const saved = chosenModel(models, defaults, { ...defaults, account: 'same' }, accounts)

  expect(modelSettings(data, automatic).meters?.quota.usedPercent).toBe(47)
  expect(modelSettings(data, saved).meters).toBeUndefined()
  expect(saved).toMatchObject({ account: 'same', thinking: 'high' })
})

test('automatic shows the earliest account recovery after all applicable blocking windows reset', () => {
  const full = { window: 'five_hour', observedAt: 10, resetsAt: 60_000, usedPercent: 100 }

  const accounts = [
    { ...work, windows: [full, { ...full, window: 'seven_day_sonnet', resetsAt: 600_000 }] },
    {
      ...personal,
      windows: [
        { ...full, resetsAt: 360_000 },
        { ...full, window: 'seven_day_opus', resetsAt: 960_000 },
      ],
    },
  ]

  expect(availabilitySummary(accounts, sonnet, null)).toBe(`Resets ${quotaTime(360_000)}`)
  expect(availabilitySummary(accounts, sonnet, 'same')).toBe(`Resets ${quotaTime(600_000)}`)
})
