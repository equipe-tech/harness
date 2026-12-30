import { expect, test } from 'bun:test'

import type { ObserverReport, ObserverSpend } from '@harness/contracts/observer-report'

import { decisionUsage, reviewText } from './decision-usage.ts'

const spend = (tokens: number, cost?: number): ObserverSpend => ({
  responses: 1,
  tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
  ...(cost !== undefined && { cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0 } }),
})

const report: ObserverReport = {
  since: 1,
  unmeasured: 1,
  outcomes: [
    { outcome: 'Suggested', count: 4 },
    { outcome: 'Nothing', count: 15 },
    { outcome: 'Failed', count: 1 },
    { outcome: 'Busy', count: 2 },
  ],
  reviews: [
    { review: 'Approved', count: 1 },
    { review: 'Edited', count: 1 },
    { review: 'Dismissed', count: 2 },
  ],
  observer: spend(20_000, 0.2),
  guidance: spend(30_000, 0.1),
  total: spend(10_000_000, 20),
}

test('adds the approved decisions to the observer and compares both with all the work', () => {
  const usage = decisionUsage(report)

  expect(usage).toMatchObject({
    share: '1.5%',
    tokenShare: '0.5%',
    spent: '$0.30 of $20.00',
    suggested: 4,
    approved: 2,
    answers: ['1 edited', '2 dismissed'],
    perDecision: { tokens: 10_000, cost: 0.1 },
  })

  expect(usage && reviewText(usage)).toBe(
    '20 reviews · 1 failed · 2 skipped · 1 without a token count',
  )
})

test('compares tokens when any part has no price instead of showing a share that is too low', () => {
  expect(decisionUsage({ ...report, observer: spend(20_000) })).toMatchObject({
    share: '0.5%',
    tokenShare: undefined,
    spent: '50K of 10M tokens',
  })
})
