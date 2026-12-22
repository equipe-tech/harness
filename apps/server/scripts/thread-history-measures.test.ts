import { expect, test } from 'bun:test'

import { pairedSavings } from './thread-history-measures.ts'

test('compares measurements by trial pair, keeps losses signed and never counts a tie as a win', () => {
  expect(pairedSavings([10, 30, 20], [20, 12, 20])).toEqual({
    pairedSavingsMs: { n: 3, min: -10, p50: 0, p95: 18 },
    wins: 1,
  })
})
