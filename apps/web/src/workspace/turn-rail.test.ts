import { expect, test } from 'bun:test'

import { markOfTurn, turnAtOffset } from './turn-rail.ts'

test('picks a turn from the shared mark under the pointer', () => {
  const turn = turnAtOffset(6 / 480, 301, 96)

  expect(turn).toBe(4)

  expect(markOfTurn(turn, 301, 96)).toBe(1)
})
