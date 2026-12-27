import { expect, test } from 'bun:test'

import { draftFlush } from './draft-flush.ts'
import { manualSchedule } from './manual-schedule.fixture.ts'

test('a close and quit share a bounded flush and a late reply cannot finish the next one', async () => {
  const clock = manualSchedule()
  const replies = new Array<(saved: boolean) => void>()
  const released = new Array<number>()

  const flush = draftFlush((settle) => {
    const index = replies.push(settle)

    return () => released.push(index)
  }, clock.schedule)

  const closing = flush()
  const quitting = flush()

  expect(replies).toHaveLength(1)

  clock.advance(2000)

  expect(await Promise.all([closing, quitting])).toEqual([false, false])

  expect(released).toEqual([1])

  const next = flush()

  replies[0]?.(false)

  replies[1]?.(true)

  expect(await next).toBe(true)

  expect(released).toEqual([1, 2])
})

test('a disconnected frame does not prevent a later flush', async () => {
  let disconnected = true

  const flush = draftFlush((settle) => {
    if (disconnected) {
      throw new Error('Frame detached')
    }

    settle(true)

    return () => undefined
  })

  expect(await flush()).toBe(false)

  disconnected = false

  expect(await flush()).toBe(true)
})
