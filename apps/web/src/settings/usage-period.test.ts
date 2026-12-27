import { afterEach, expect, test } from 'bun:test'

import { periodRequest } from './usage-period.ts'

const zone = process.env['TZ']

afterEach(() => {
  if (zone === undefined) {
    delete process.env['TZ']
  } else {
    process.env['TZ'] = zone
  }
})

test('gives both occurrences of a repeated hour their own slot', () => {
  process.env['TZ'] = 'America/New_York'

  const { starts, end } = periodRequest('Today', Date.UTC(2026, 10, 1, 17))

  expect(starts).toHaveLength(25)

  expect(starts.slice(1, 4)).toEqual([
    Date.UTC(2026, 10, 1, 5),
    Date.UTC(2026, 10, 1, 6),
    Date.UTC(2026, 10, 1, 7),
  ])

  expect(end).toBe(Date.UTC(2026, 10, 2, 5))
})
