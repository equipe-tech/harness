import { expect, test } from 'bun:test'

import { Schema } from 'effect'

import { UsageRequest } from './usage-report.ts'

const accepts = Schema.is(UsageRequest)
const day = 24 * 60 * 60_000

test('accepts only rising slots within the longest supported range', () => {
  expect(accepts({ starts: [0, day], end: 2 * day })).toBe(true)

  expect(accepts({ starts: [0, 0], end: day })).toBe(false)

  expect(accepts({ starts: [day, 0], end: 2 * day })).toBe(false)

  expect(accepts({ starts: [0, day], end: day })).toBe(false)

  expect(accepts({ starts: [0], end: 401 * day })).toBe(false)
})
