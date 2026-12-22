import { expect, test } from 'bun:test'

import { controlFailure, initializeUsage, usageReport } from './claude-usage.ts'
import { accountKey } from './recorded-account.ts'

const initialized = { status: 'Ready', verified: true, plan: 'secret', models: [] } as const

test('rejects plan and model data for the same email in a different organization', () => {
  const email = 'member@example.com'

  const selected = {
    provider: 'Claude',
    id: accountKey(email, 'selected'),
    label: email,
    directory: undefined,
  } as const

  const initialize = (orgId: string) =>
    initializeUsage(
      {
        account: { email, orgId, subscriptionType: 'team' },
        models: [{ value: 'claude-opus-5-5', supportedEffortLevels: ['high'] }],
      },
      selected,
    )

  expect(initialize('selected')).toEqual({
    status: 'Ready',
    verified: true,
    plan: 'team',
    models: [{ id: 'claude-opus-5-5', thinkingLevels: ['high'] }],
  })

  expect(initialize('other')).toEqual({ status: 'SignedOut' })
})

test('ignores limits when unavailable by design and never publishes arbitrary plan names', () => {
  expect(
    usageReport(
      {
        subscription_type: 'secret',
        rate_limits_available: false,
        rate_limits: {
          five_hour: { utilization: 50, resets_at: '2027-01-01T00:00:00Z' },
        },
      },
      initialized,
      '2.1.346',
      50,
    ),
  ).toEqual({
    health: { checkedAt: 50, version: '2.1.346', status: 'Unsupported', models: [] },
    windows: [],
  })
})

test('treats an unreadable plan response as a failed check rather than a fresh empty quota', () => {
  expect(
    usageReport(
      {
        rate_limits_available: true,
        rate_limits: { five_hour: null, seven_day: { utilization: '42' } },
      },
      initialized,
      '2.1.346',
      100,
    ),
  ).toEqual({
    health: { checkedAt: 100, version: '2.1.346', status: 'Unavailable', models: [] },
    windows: [],
  })
})

test('distinguishes a rejected sign-in from an unsupported request or a transport failure', () => {
  expect(controlFailure('HTTP 401: secret')).toBe('SignedOut')
  expect(controlFailure('Unknown control request: get_usage')).toBe('Unsupported')
  expect(controlFailure('Failed to fetch rate limits')).toBe('Unavailable')
})
