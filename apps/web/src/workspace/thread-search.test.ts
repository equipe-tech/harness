import { expect, test } from 'bun:test'

import { findOccurrences } from './thread-search.ts'

const offsets = (text: string, query: string) =>
  findOccurrences(text, query).map(({ offset }) => offset)

const lengths = (text: string, query: string) =>
  findOccurrences(text, query).map(({ length }) => length)

test.each([
  ['Deploy the Deployment', 'deploy', [0, 11]],
  ['aaaa', 'aa', [0, 2]],
  ['İİİ needle', 'needle', [4]],
  ['Visit İstanbul', 'istanbul', [6]],
  ['Add "use client" at the top', '“use client”', [4]],
  ['Add “use client” at the top', '"use client"', [4]],
  ['(café) café', '(café)', [0]],
  ['한 하 ế ê'.normalize('NFD'), '하', [4]],
  ['한 하 ế ê'.normalize('NFD'), 'ê', [11]],
  ['café cafe cafétéria cafeteria'.normalize('NFD'), 'cafe', [6, 23]],
  ['le café'.normalize('NFD'), 'le cafe', []],
  ['I\u0307zmir şehri', 'izmir şehri', [0]],
  ['I\u0307z iz', 'iz', [0, 4]],
  ['ée\u0301e', 'ée', [1]],
  ['กิน नमस्ते ❤\uFE0F', 'नमस', [4]],
  ['Sure, I’ll check', "i'll", [6]],
  ['call fn(x) and fn+x', 'fn(', [5]],
])('finds whole characters of %j for %j', (text, query, expected) => {
  expect(offsets(text, query)).toEqual(expected)
})

test('measures a match by the text it covers, not by the query', () => {
  const mixed = 'Le caf\u00e9 et le cafe\u0301'

  expect(offsets(mixed, 'café')).toEqual([3, 14])

  expect(lengths(mixed, 'café')).toEqual([4, 5])

  expect(lengths('I\u0307stanbul İstanbul', 'istanbul')).toEqual([9, 8])
})

test('matches a query space against a whole whitespace run in linear time', () => {
  expect(offsets('xx use client and use  client', 'use client')).toEqual([3, 18])

  expect(offsets('a  z', ' z')).toEqual([1])

  expect(offsets(`${' '.repeat(100_000)}x`, ' z')).toEqual([])
})
