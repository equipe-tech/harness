import { expect, test } from 'bun:test'

import { BoundedOutput, OutputTail } from './bounded-output.ts'

test('preserves a UTF-8 character split across the end of the circular buffer', () => {
  const tail = new OutputTail(8)

  tail.append(Buffer.from('abcd'))

  tail.append(Buffer.from('ef📘'))

  expect(tail.read().toString('utf8')).toBe('cdef📘')
})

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
