import { expect, test } from 'bun:test'

import { makeQueryText } from './database-query-text.ts'

test('reader statements reference the original request, not the current occupant of a recycled slot', () => {
  const sender = makeQueryText()
  const reader = makeQueryText()
  const sql = "SELECT '" + 'a'.repeat(200) + "' AS sample"

  expect(reader.decode(1, sender.encode(1, sql))).toBe(sql)

  const repeated = sender.encode(2, sql)

  expect(repeated).toBe(1)
  expect(reader.decode(2, repeated)).toBe(sql)
  expect(() => makeQueryText().decode(2, repeated)).toThrow('Unrecognized reader statement.')

  for (let id = 3; id < 100; id++) {
    reader.decode(id, sender.encode(id, sql + id))
  }

  expect(() => reader.decode(100, repeated)).toThrow('Unrecognized reader statement.')
  expect(reader.decode(101, sender.encode(101, sql))).toBe(sql)
})
