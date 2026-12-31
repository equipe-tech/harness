import { expect, test } from 'bun:test'

import { approach } from './timeline-rise.ts'

const settle = (frames: number, seconds: number) => {
  let motion = { position: 0, velocity: 0 }

  for (let frame = 0; frame < frames; frame++) {
    motion = approach(motion, 100, seconds)
  }

  return motion.position
}

test('reaches the same place at 60 and 120 frames per second without passing the end', () => {
  expect(settle(12, 1 / 120)).toBeCloseTo(settle(6, 1 / 60), 6)

  expect(settle(60, 1 / 60)).toBeCloseTo(100, 1)

  expect(settle(60, 1 / 60)).toBeLessThanOrEqual(100)
})
