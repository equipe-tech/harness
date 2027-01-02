import { expect, test } from 'bun:test'

import { selectMatch } from './thread-find-matches.ts'

const rows = [
  { row: '1', count: 2 },
  { row: '2', count: 0 },
  { row: '3', count: 1 },
]

test.each([
  [undefined, 0, { total: 3, index: 0, match: { row: '1', occurrence: 0 } }],
  [{ row: '2', occurrence: 0 }, 0, { total: 3, index: 2, match: { row: '3', occurrence: 0 } }],
  [{ row: '3', occurrence: 1 }, 0, { total: 3, index: 0, match: { row: '1', occurrence: 0 } }],
  [{ row: '3', occurrence: 0 }, 1, { total: 3, index: 0, match: { row: '1', occurrence: 0 } }],
  [{ row: '1', occurrence: 0 }, -1, { total: 3, index: 2, match: { row: '3', occurrence: 0 } }],
  [{ row: 'gone', occurrence: 4 }, 0, { total: 3, index: 0, match: { row: '1', occurrence: 0 } }],
])('starts at %j and steps %i with wraparound', (start, offset, expected) => {
  expect(selectMatch(rows, start, offset)).toEqual(expected)
})

test('keeps the selected match when new matches arrive before it', () => {
  const grown = [{ row: '0', count: 5 }, ...rows]

  expect(selectMatch(grown, { row: '3', occurrence: 0 }, 0)).toEqual({
    total: 8,
    index: 7,
    match: { row: '3', occurrence: 0 },
  })
})
