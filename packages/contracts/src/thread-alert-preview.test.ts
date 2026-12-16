import { expect, test } from 'bun:test'

import { Schema } from 'effect'

import { GetThreadAlertPreviews } from './thread-alert-preview.ts'

test('limits preview batches to 16 question or completion keys', () => {
  const accepts = Schema.is(GetThreadAlertPreviews.payloadSchema)

  const keys = Array.from({ length: 16 }, (_, index) => ({
    id: String(index),
    kind: 'Done',
    sequence: 1,
  }))

  expect(accepts({ keys })).toBe(true)
  expect(accepts({ keys: [...keys, { id: 'extra', kind: 'Waiting', sequence: 2 }] })).toBe(false)
  expect(accepts({ keys: [{ id: 'failed', kind: 'Failed', sequence: 1 }] })).toBe(false)
})
