import { expect, test } from 'bun:test'

import { isAtTimelineEnd, turnScrollTop } from './timeline-scroll.ts'

test('places a picked turn below the top fade from a scrolled timeline', () => {
  expect(
    turnScrollTop({ scrollTop: 300, timelineTop: 100, turnTop: 340, scrollMargin: '48px' }),
  ).toBe(492)
})

test('treats a timeline within a pixel of its bottom as at the end', () => {
  expect(isAtTimelineEnd({ scrollHeight: 1600, scrollTop: 999.5, clientHeight: 600 })).toBe(true)
})

test('leaves a timeline scrolled above its bottom where the reader put it', () => {
  expect(isAtTimelineEnd({ scrollHeight: 1600, scrollTop: 998, clientHeight: 600 })).toBe(false)
})
