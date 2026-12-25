import { expect, test } from 'bun:test'

import { codeRuns } from './code-tokenizer.ts'
import { diffRows } from './diff-rows.ts'

const file = {
  path: 'src/totals.ts',
  state: 'Modified' as const,
  additions: 1,
  deletions: 1,
  patch: '@@ -14,2 +14,2 @@\n const open = 1\n-return round(price)\n+return floor(price)',
}

test('splits a changed line into its syntax and its changed words without losing text', () => {
  const rows = diffRows(file, 1500, true)

  const code = rows.code(
    rows.sources.map((source) => ({
      language: 'typescript',
      source,
      runs: codeRuns('typescript', source),
    })),
  )

  const before = code.Before.get(15) ?? []
  const after = code.After.get(15) ?? []

  expect(before.map(({ text }) => text).join('')).toBe('return round(price)')

  expect(before.filter(({ changed }) => changed).map(({ text }) => text)).toEqual(['round'])

  expect(after.filter(({ changed }) => changed).map(({ text }) => text)).toEqual(['floor'])

  expect(after[0]).toEqual({ text: 'return', syntax: 'syntax-keyword', changed: false })
})

test('shows the text and the changed words of a diff before its colors arrive', () => {
  const after = diffRows(file, 1500, true).code([]).After.get(15)

  expect(after).toEqual([
    { text: 'return ', syntax: undefined, changed: false },
    { text: 'floor', syntax: undefined, changed: true },
    { text: '(price)', syntax: undefined, changed: false },
  ])
})
