import { expect, test } from 'bun:test'

import { nextZoom, pinchedZoom, previousZoom } from './zoom-gesture.ts'

test('steps from a pinched zoom to the nearest preset on either side', () => {
  expect(nextZoom(137)).toBe(150)

  expect(previousZoom(137)).toBe(125)

  expect(nextZoom(800)).toBeUndefined()

  expect(previousZoom(50)).toBeUndefined()
})

test('returns to the same zoom after equal pinches out and in and stays within its limits', () => {
  expect(pinchedZoom(pinchedZoom(100, -20), 20)).toBeCloseTo(100, 6)

  expect(pinchedZoom(790, -50)).toBe(800)

  expect(pinchedZoom(51, 50)).toBe(50)
})
