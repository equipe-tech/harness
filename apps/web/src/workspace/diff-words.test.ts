import { expect, test } from 'bun:test'

import { changedWords } from './diff-words.ts'

const marked = (before: string, after: string) => {
  const ranges = changedWords(before, after)

  return {
    before: ranges.before.map(({ from, to }) => before.slice(from, to)),
    after: ranges.after.map(({ from, to }) => after.slice(from, to)),
  }
}

test('marks each replaced word and leaves the words that both lines share', () => {
  expect(marked('return round(price, 2)', 'return floor(price, 4)')).toEqual({
    before: ['round', '2'],
    after: ['floor', '4'],
  })
})

test('joins changed words that only a space separates', () => {
  expect(marked('const total = sum(all)', 'const total = await fast sum(all)')).toEqual({
    before: [],
    after: ['await fast'],
  })
})

test('marks nothing when the two lines have little in common', () => {
  expect(marked('import { a } from "one"', 'export default class Timeline {}')).toEqual({
    before: [],
    after: [],
  })
})
