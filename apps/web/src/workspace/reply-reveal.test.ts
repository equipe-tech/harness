import { expect, test } from 'bun:test'

import { fadeBands, writingPace } from './reply-reveal.ts'

test('spreads each text update over the time until the next one', () => {
  expect(writingPace(600, 1000)).toBe(500)

  expect(writingPace(3200, 60_000)).toBe(2000)

  expect(writingPace(10, 1000)).toBe(120)
})

test('hides the text after the written end and fades the text just before it', () => {
  expect(fadeBands(100, 150)).toEqual([
    { name: 'reply-hidden', from: 100, to: 150 },
    { name: 'reply-faint', from: 92, to: 100 },
    { name: 'reply-soft', from: 84, to: 92 },
    { name: 'reply-clear', from: 76, to: 84 },
  ])
})

test('never fades text that was already fully visible', () => {
  expect(fadeBands(100, 150, 100).map(({ from }) => from)).toEqual([100, 100, 100, 100])
})
