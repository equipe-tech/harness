import { expect, test } from 'bun:test'

import { makeDifferenceLog } from './model-context-diff.ts'

test('reports the comparison site without including values or user-controlled object keys', () => {
  const log = makeDifferenceLog<{ readonly sequence: number }>(2)

  log.compare({ sequence: 9 }, 'messages', {
    reference: { 'private-file': 'first text' },
    candidate: { 'private-file': 'second text' },
  })

  expect(log.summary()).toEqual({
    compared: 1,
    differences: 1,
    first: [{ sequence: 9, field: 'messages' }],
  })
})
