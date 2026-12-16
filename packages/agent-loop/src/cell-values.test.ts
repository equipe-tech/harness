import { expect, test } from 'bun:test'

import { stageCellValues } from './cell-values.ts'

test('returns both key and value bytes to the UTF-8 limit only once', () => {
  const full = JSON.stringify('x'.repeat(262_142))
  const value = JSON.stringify('é'.repeat(131_068))

  const staged = stageCellValues([
    ['a', full],
    ['b', full],
    ['c', full],
    ['猫', value],
  ])

  expect(staged.put('猫', null)).toBe(true)
  expect(staged.put('猫', null)).toBe(true)
  expect(staged.put('犬', JSON.stringify('x'.repeat(262_137)))).toBe(false)
  expect(staged.put('犬', value)).toBe(true)
})

test('rejects the next distinct deletion without losing the value or adding a marker', () => {
  const staged = stageCellValues([['saved', '42']])

  for (let i = 0; i < 2048; i++) {
    staged.put(String(i), null)
  }

  expect(staged.writes.size).toBe(2048)
  expect(staged.put('saved', null)).toBe(false)
  expect(staged.get('saved')).toBe('42')
  expect(staged.writes.has('saved')).toBe(false)
  expect(staged.put('0', '41')).toBe(true)
})
