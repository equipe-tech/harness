import { expect, test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { Trigger } from './composer-trigger.ts'
import { fileDrawer, fileQuery } from './file-mentions.ts'

const shown = (search: Parameters<typeof fileDrawer>[1], query = 'quote') => {
  const { groups, empty, searching } = fileDrawer(query, search, (path) => path)

  return {
    rows: groups.flatMap(({ label, rows }) =>
      rows.map((row) => [label, row.icon, row.label, row.description, row.title, row.picked]),
    ),
    empty,
    searching,
  }
}

const typed = (query: string) =>
  fileQuery({
    trigger: Trigger.Open({ character: '@', start: 0, query, active: null }),
    sending: false,
  })

test('shows one line while a search runs, when nothing matches, and when the search fails', () => {
  expect([
    shown(AsyncResult.initial(true)),
    shown(AsyncResult.success(['old.ts'], { waiting: true })),
    shown(AsyncResult.success([])),
    shown(AsyncResult.fail(new WorkspaceError({ reason: 'Unavailable' }))),
  ]).toEqual([
    { rows: [], empty: 'Searching files…', searching: true },
    { rows: [], empty: 'Searching files…', searching: true },
    { rows: [], empty: 'No matching file', searching: false },
    { rows: [], empty: 'Could not search the files', searching: false },
  ])
})

test('does not search a query longer than the server accepts and says why', () => {
  const long = `src/${'a'.repeat(253)}`

  expect([typed(long.slice(0, 256)), typed(long)]).toEqual([long.slice(0, 256), undefined])

  expect(shown(AsyncResult.success(['old.ts']), long)).toEqual({
    rows: [],
    empty: 'The path is too long to search',
    searching: undefined,
  })
})
