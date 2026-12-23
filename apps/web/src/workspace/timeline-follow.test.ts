import { expect, test } from 'bun:test'

import { followTimeline } from './timeline-follow.ts'
import type { FollowChange } from './timeline-follow.ts'

const followed = ({ turn = '2', latestTop = 400 } = {}) => {
  const changes: Array<FollowChange> = []
  const latest = { turn, top: latestTop }
  const jumps: Array<ScrollToOptions> = []

  const view = {
    scrollTop: 1000,
    scrollHeight: 1600,
    clientHeight: 600,
    scrollTo: (options: ScrollToOptions) => {
      jumps.push(options)
    },
  }

  const follow = followTimeline(
    view,
    { turn: () => latest.turn, top: () => latest.top },
    (change) => {
      changes.push(change)
    },
  )

  follow.resized()

  return { view, latest, follow, changes, jumps }
}

test('pauses with the new prompt in view when a started turn outgrows the view', () => {
  const { view, latest, follow, changes } = followed()

  view.scrollHeight = 2200

  latest.turn = '6'
  latest.top = 1600

  view.scrollTop = 1600

  follow.scrolled()

  follow.resized()

  view.scrollHeight = 2500

  follow.resized()

  expect(changes).toEqual(['Paused'])

  expect(view.scrollTop).toBe(1600)
})

test('lets a turn navigator jump leave the end before growth can pin it back', () => {
  const { view, follow, changes } = followed()

  follow.released()

  view.scrollTop = 995

  follow.scrolled()

  view.scrollHeight = 1640

  follow.resized()

  expect(changes).toEqual(['Paused'])

  expect(view.scrollTop).toBe(995)
})

test('resumes following when a taller view brings a paused reader back to the end', () => {
  const { view, follow, changes } = followed()

  view.scrollTop = 400

  follow.scrolled()

  view.clientHeight = 1200

  follow.resized()

  expect(changes).toEqual(['Paused', 'Resumed'])
})

test('resumes after Jump to latest only when the smooth scroll reaches the end', () => {
  const { view, follow, changes, jumps } = followed()

  view.scrollTop = 400

  follow.scrolled()

  follow.jumped('smooth')

  view.scrollTop = 700

  follow.scrolled()

  expect(changes).toEqual(['Paused'])

  view.scrollHeight = 1700

  follow.resized()

  view.scrollTop = 1100

  follow.scrolled()

  expect(changes).toEqual(['Paused', 'Resumed'])

  expect(jumps.map(({ top }) => top)).toEqual([1600, 1700])
})

test('drops a Jump to latest that the reader interrupts', () => {
  const { view, follow, changes, jumps } = followed()

  view.scrollTop = 400

  follow.scrolled()

  follow.jumped('smooth')

  view.scrollTop = 700

  follow.scrolled()

  view.scrollTop = 650

  follow.scrolled()

  view.scrollHeight = 1700

  follow.resized()

  expect(changes).toEqual(['Paused'])

  expect(jumps).toHaveLength(1)
})

test('keeps a turn jump from just above the end paused while a resize reaches the end', () => {
  const { view, follow, changes } = followed()

  view.scrollTop = 970

  follow.scrolled()

  follow.released()

  follow.progressed()

  view.clientHeight = 620

  follow.resized()

  expect(changes).toEqual(['Paused', 'Missed'])
})

test('resumes when the reader scrolls down to the end after a jump that did not move', () => {
  const { view, follow, changes } = followed()

  view.scrollTop = 970

  follow.scrolled()

  follow.released()

  view.scrollTop = 1000

  follow.scrolled()

  expect(changes).toEqual(['Paused', 'Resumed'])
})

test('resumes when the view reaches the end after a fold moved the reader', () => {
  const { view, follow, changes } = followed()

  view.scrollTop = 400

  follow.anchored()

  view.clientHeight = 1200

  follow.resized()

  expect(changes).toEqual(['Paused', 'Resumed'])
})
