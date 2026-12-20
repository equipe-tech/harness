import { expect, test } from 'bun:test'

import { BoundedOutput } from './bounded-output.ts'

test('keeps whole UTF-8 ends across wraps and starts a fresh tail after a read', () => {
  const buffer = new BoundedOutput()

  buffer.append('π🍐' + 'x'.repeat(524_282))

  buffer.append('y'.repeat(1_048_573))

  buffer.append('📘end')

  expect(buffer.take(8, '[...]')).toBe('π[...]end')
  expect(buffer.size).toBe(0)

  buffer.append('z'.repeat(524_288))

  buffer.append('x')

  expect(buffer.take(9, '[...]')).toBe('zzzzz[...]zzzx')
  expect(buffer.take(9, '[...]')).toBe('')
})
