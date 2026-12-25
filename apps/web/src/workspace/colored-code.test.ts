import { expect, test } from 'bun:test'

import { finishedCode, forgetOutgrown, overlappingCode, rememberCode } from './colored-code.ts'

const code = (language: string, source: string) => ({
  language,
  source,
  runs: new Uint32Array(),
})

const opened = (source: string) => overlappingCode('typescript', source)?.source

test('opens a block with the colors that cover the most of its text', () => {
  const sources = [
    'const a',
    'const a = 123',
    'let b\nlet c',
    'let b\nlet c = 3\nlet d',
    'let b\nlet other = 4\nlet long',
    '\nlet e',
  ]

  for (const source of sources) {
    rememberCode(code('typescript', source), Symbol('earlier block'))
  }

  expect(opened('const a = 1')).toBe('const a')
  expect(opened('const a = 1234')).toBe('const a = 123')
  expect(opened('let b\nlet c = 3\nlet')).toBe('let b\nlet c = 3\nlet d')
  expect(opened('let b\nlet c = 1')).toBe('let b\nlet c')
  expect(opened('\nlet e = 5')).toBe('\nlet e')
  expect(opened('return')).toBeUndefined()
  expect(overlappingCode('python', 'const a = 1')).toBeUndefined()
})

test('drops the steps of a growing block unless another block uses them', () => {
  const block = Symbol('growing block')
  const alone = code('json', '[1')
  const shared = code('json', '[1, 2')
  const whole = code('json', '[1, 2]')

  for (const step of [alone, shared, whole]) {
    rememberCode(step, block)

    finishedCode('json', step.source, block)
  }

  finishedCode('json', shared.source, Symbol('other block'))

  forgetOutgrown(alone, shared, block)

  forgetOutgrown(shared, whole, block)

  const kept = [alone, shared, whole].map(({ source }) => finishedCode('json', source)?.source)

  expect(kept).toEqual([undefined, '[1, 2', '[1, 2]'])
})

test('keeps a step of a growing block that colors the start of another block', () => {
  const block = Symbol('growing block')
  const step = code('css', 'a {')
  const whole = code('css', 'a { color: red')

  rememberCode(step, block)

  expect(overlappingCode('css', 'a { margin: 0')).toBe(step)

  rememberCode(whole, block)

  forgetOutgrown(step, whole, block)

  expect(finishedCode('css', step.source)).toBe(step)
})
