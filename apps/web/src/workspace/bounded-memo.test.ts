import { expect, test } from 'bun:test'

import { boundedMemo } from './bounded-memo.ts'

test('keeps cached keys within a character budget and never caches a key above it', () => {
  const computed: Array<string> = []

  const memo = boundedMemo(6, (key) => {
    computed.push(key)

    return key.length
  })

  memo('abc')

  memo('de')

  memo('abc')

  memo('fg')

  memo('de')

  memo('abc')

  memo('abcdefg')

  memo('abcdefg')

  expect(computed).toEqual(['abc', 'de', 'fg', 'de', 'abc', 'abcdefg', 'abcdefg'])
})
