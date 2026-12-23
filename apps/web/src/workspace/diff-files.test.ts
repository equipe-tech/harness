import { expect, test } from 'bun:test'

import type { DiffFile } from '@harness/contracts/pull-request-detail'

import { diffTree, openFiles } from './diff-files.ts'
import type { DiffEntry } from './diff-files.ts'
import { emptyPullRequestPage, rowsOf, viewedSlot } from './pull-request-page.ts'

const file = (path: string, lines = 1, viewed = false): DiffFile => ({
  path,
  state: 'Modified',
  additions: lines,
  deletions: 0,
  patch: Array.from({ length: lines }, () => '+line').join('\n'),
  viewed,
})

const outline = (entries: ReadonlyArray<DiffEntry>): ReadonlyArray<unknown> =>
  entries.map((entry) =>
    entry._tag === 'File' ? entry.file.path : [entry.name, ...outline(entry.entries)],
  )

test('joins folders that hold only one folder and keeps the order of the files', () => {
  expect(
    outline(
      diffTree([
        file('apps/web/src/a.ts'),
        file('apps/web/src/parts/b.ts'),
        file('apps/web/src/parts/c.ts'),
        file('README.md'),
      ]),
    ),
  ).toEqual([
    [
      'apps/web/src',
      'apps/web/src/a.ts',
      ['parts', 'apps/web/src/parts/b.ts', 'apps/web/src/parts/c.ts'],
    ],
    'README.md',
  ])
})

test('opens files until the row budget ends and folds the viewed ones', () => {
  const files = [file('a.ts', 1000), file('b.ts', 10, true), file('c.ts', 600), file('d.ts', 5)]

  expect([...openFiles(files, emptyPullRequestPage, 'acme/app#1')]).toEqual(['a.ts', 'c.ts'])
})

test('charges a file that is no longer viewed against the row budget', () => {
  const key = 'acme/app#1'
  const files = [file('a.ts', 1500, true), file('b.ts', 1500, true), file('c.ts', 5)]

  const page = {
    ...emptyPullRequestPage,
    viewed: { [viewedSlot(key, 'a.ts')]: false, [viewedSlot(key, 'b.ts')]: false },
  }

  expect([...openFiles(files, page, key)]).toEqual(['a.ts'])
})

test('lets an explicit choice override the budget and the viewed mark', () => {
  const files = [file('a.ts', 2000), file('b.ts', 10, true), file('c.ts', 5)]
  const page = { ...emptyPullRequestPage, folds: { 'a.ts': false, 'b.ts': true, 'c.ts': true } }

  expect([...openFiles(files, page, 'acme/app#1')]).toEqual(['b.ts', 'c.ts'])
})

test('gives a file named like an object member the default row limit and fold', () => {
  const files = [file('a.ts', 1500), file('constructor')]

  expect(rowsOf(emptyPullRequestPage, 'constructor')).toBe(1500)

  expect([...openFiles(files, emptyPullRequestPage, undefined)]).toEqual(['a.ts'])
})
