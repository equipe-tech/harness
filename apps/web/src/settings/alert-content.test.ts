import { expect, test } from 'bun:test'

import { alertText } from './alert-content.ts'

const content = {
  title: 'Refresh balances',
  projectName: 'Billing',
  provider: 'Codex',
  status: 'Failed',
  alert: { kind: 'Failed', sequence: 32, reason: 'UsageLimitReached', paused: true },
} as const

test('keeps names and failure details behind the selected privacy level and distinguishes pauses', () => {
  expect(alertText({ ...content, level: 'Private' }, 'private')).toEqual({
    title: 'Harness',
    description: 'Run paused',
    type: 'error',
  })

  expect(alertText({ ...content, level: 'Names' }, 'private')).toEqual({
    title: 'Run paused: Refresh balances',
    description: 'Billing',
    type: 'error',
  })

  expect(alertText({ ...content, level: 'Preview' }, 'private')).toEqual({
    title: 'Run paused: Refresh balances',
    description: 'Billing · Codex reached its usage limit.',
    type: 'error',
  })
})
