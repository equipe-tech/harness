import { expect, test } from 'bun:test'

import { inputChunks } from './terminal-input.ts'

test('splits a long paste within the limit without cutting a character in half', () => {
  expect(inputChunks('abc😀de', 4)).toEqual(['abc', '😀de'])

  expect(inputChunks('abcdefgh', 4)).toEqual(['abcd', 'efgh'])
})
