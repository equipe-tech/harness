import { expect, test } from 'bun:test'

import { diffRows } from './diff-rows.ts'

const file = {
  path: 'src/totals.ts',
  state: 'Modified' as const,
  additions: 1,
  deletions: 1,
  patch: '@@ -14,2 +14,2 @@\n const open = 1\n-return round(price)\n+return floor(price)',
}

test('splits a changed line into its syntax and its changed words without losing text', () => {
  const { code } = diffRows(file, 1500, true)
  const before = code.Before.get(15) ?? []
  const after = code.After.get(15) ?? []

  expect(before.map(({ text }) => text).join('')).toBe('return round(price)')

  expect(before.filter(({ changed }) => changed).map(({ text }) => text)).toEqual(['round'])

  expect(after.filter(({ changed }) => changed).map(({ text }) => text)).toEqual(['floor'])

  expect(after[0]).toEqual({ text: 'return', syntax: 'syntax-keyword', changed: false })
})
