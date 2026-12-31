import { expect, test } from 'bun:test'

import { terminalInline } from './terminal-inline.ts'

test('escapes invisible characters by their whole code point', () => {
  expect(terminalInline('a\u{e0067}b\u{e007f}c\u009bd\ne')).toBe(
    String.raw`a\u{e0067}b\u{e007f}c\u009bd\ne`,
  )
})
