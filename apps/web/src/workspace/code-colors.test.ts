import { expect, test } from 'bun:test'

import { codeLines, codeRun } from './code-colors.ts'

const colored = {
  language: 'typescript',
  source: 'const a = 1\nlet b',
  runs: Uint32Array.of(
    codeRun(5, '#F97583'),
    codeRun(5, undefined),
    codeRun(1, '#79B8FF'),
    codeRun(3, '#F97583'),
    codeRun(2, undefined),
  ),
}

const first = [
  { text: 'const', syntax: 'syntax-keyword' },
  { text: ' a = ', syntax: undefined },
  { text: '1', syntax: 'syntax-constant' },
]

test('keeps the colors of a growing block and shows its new text as plain', () => {
  expect(codeLines('const a = 1\nlet b2 = 3\nlet c', colored)).toEqual([
    first,
    [
      { text: 'let', syntax: 'syntax-keyword' },
      { text: ' b', syntax: undefined },
      { text: '2 = 3', syntax: undefined },
    ],
    [{ text: 'let c', syntax: undefined }],
  ])
})

test('shows an edited line and every line after it as plain current text', () => {
  expect(codeLines('const a = 1\nvar x\nlet b', colored)).toEqual([
    first,
    [{ text: 'var x', syntax: undefined }],
    [{ text: 'let b', syntax: undefined }],
  ])
})
