import { expect, test } from 'bun:test'

import { makeThreadFrameLag } from './thread-frame-lag.ts'

test('the first covering detail records every commit once for each tab', () => {
  const lag = makeThreadFrameLag(2)

  lag.commit(3, 10)

  lag.commit(6, 12)

  lag.detail(0, 6, 16)

  lag.detail(0, 6, 18)

  lag.detail(1, 3, 19)

  expect(lag.samples).toEqual([6, 4, 9])
  expect(lag.caughtUp()).toBe(false)

  lag.detail(1, 7, 22)

  expect(lag.samples).toEqual([6, 4, 9, 10])
  expect(lag.caughtUp()).toBe(true)
})

test('a detail visible before acknowledgement has no remaining wait', () => {
  const lag = makeThreadFrameLag(1)

  lag.detail(0, 3, 1)

  lag.commit(3, 2)

  lag.detail(0, 4, 3)

  expect(lag.samples).toEqual([0])
  expect(lag.caughtUp()).toBe(true)
})
