import { expect, test } from 'bun:test'

import { selectedTextLines, terminalExcerptText } from './terminal-selection.ts'

test('cited output loses the blank lines around it and the spaces at the end of each line', () => {
  expect(terminalExcerptText('\r\n  \r\n  a  \r\n   \r\nb  c\t\r\n')).toBe('  a\n\nb  c\t')
  expect(terminalExcerptText('  \n\n')).toBe('')
})

test('the lines skip the blank rows that the text lost', () => {
  expect(selectedTextLines(10, ['', 'a', '', 'b', '  '])).toEqual({ startLine: 12, endLine: 14 })
  expect(selectedTextLines(0, ['a'])).toEqual({ startLine: 1, endLine: 1 })
})
