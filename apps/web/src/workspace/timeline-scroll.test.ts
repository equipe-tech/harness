import { expect, test } from 'bun:test'

import { followsTimeline, isAtTimelineEnd, turnScrollTop } from './timeline-scroll.ts'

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

test('keeps following when new content grows below a reader who did not scroll', () => {
  expect(
    followsTimeline(true, 1000, { scrollHeight: 1900, scrollTop: 1000, clientHeight: 600 }),
  ).toBe(true)
})

test('pauses following when the reader scrolls up away from the end', () => {
  expect(
    followsTimeline(true, 1000, { scrollHeight: 1600, scrollTop: 880, clientHeight: 600 }),
  ).toBe(false)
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
