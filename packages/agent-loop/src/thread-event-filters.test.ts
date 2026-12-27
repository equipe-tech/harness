import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { storedTagIn } from './thread-event-filters.ts'

test('a tag filter stays unknown for a missing tag and false for any other value', () => {
  using db = new Database(':memory:')

  const filter = storedTagIn(['RunEnded', 'RunPaused', 'RunCancelled'])

  const read = db.query(
    `SELECT ${filter} AS matched, NOT (${filter}) AS negated FROM (SELECT ? AS payload)`,
  )

  const results = [
    'not json',
    '{}',
    'null',
    '{"_tag":null}',
    '{"_tag":7}',
    '{"_tag":""}',
    '{"_tag":"runended"}',
    '{"_tag":["RunEnded"]}',
    String.raw`{"_tag":"Run\u0045nded"}`,
    '{"_tag":"RunCancelled"}',
  ].map((payload) => read.values(payload)[0])

  expect(results).toEqual([
    [null, null],
    [null, null],
    [null, null],
    [null, null],
    [0, 1],
    [0, 1],
    [0, 1],
    [0, 1],
    [1, 0],
    [1, 0],
  ])
})
