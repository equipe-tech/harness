import { expect, test } from 'bun:test'

import { followsTimeline, isAtTimelineEnd } from './timeline-scroll.ts'

test('treats a timeline within a pixel of its bottom as at the end', () => {
  expect(isAtTimelineEnd({ scrollHeight: 1600, scrollTop: 999.5, clientHeight: 600 })).toBe(true)
})

test('keeps following when new content grows below a reader who did not scroll', () => {
  expect(
    followsTimeline(true, 1000, { scrollHeight: 1900, scrollTop: 1000, clientHeight: 600 }),
  ).toBe(true)
})

test('stays paused while the reader scrolls down short of the end', () => {
  expect(
    followsTimeline(false, 600, { scrollHeight: 1600, scrollTop: 900, clientHeight: 600 }),
  ).toBe(false)
})

test('resumes following when the reader returns within a few pixels of the end', () => {
  expect(
    followsTimeline(false, 900, { scrollHeight: 1600, scrollTop: 990, clientHeight: 600 }),
  ).toBe(true)
})
