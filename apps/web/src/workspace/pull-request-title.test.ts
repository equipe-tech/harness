import { expect, test } from 'bun:test'

import { titleParts } from './pull-request-title.ts'

test('separates only a conventional or bracketed prefix', () => {
  expect(
    ['feat(web)!: add a tree', '[Bug] Fix totals', 'Note this: it matters', 'fix:'].map(titleParts),
  ).toEqual([
    { lead: 'feat(web)!: ', rest: 'add a tree' },
    { lead: '[Bug] ', rest: 'Fix totals' },
    { lead: '', rest: 'Note this: it matters' },
    { lead: '', rest: 'fix:' },
  ])
})
