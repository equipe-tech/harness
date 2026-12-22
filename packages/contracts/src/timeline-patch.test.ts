import { expect, test } from 'bun:test'

import type { TimelineEntry } from './thread-timeline.ts'
import { diffTimeline, patchTimeline } from './timeline-patch.ts'

const message = (sequence: number, text: string): TimelineEntry => ({
  _tag: 'Message',
  sequence,
  role: 'User',
  text,
  sentAt: null,
})

type Work = Extract<TimelineEntry, { _tag: 'Work' }>

const thought = (sequence: number, text: string): Work['steps'][number] => ({
  _tag: 'Thought',
  sequence,
  text,
})

const work = (steps: Work['steps'], finishedAt: number | null = null): Work => ({
  _tag: 'Work',
  sequence: 2,
  startedAt: 0,
  finishedAt,
  open: finishedAt === null,
  steps,
})

const first = thought(2, 'First')
const second = thought(3, 'Second')

test('a new step in an open work block sends only that step', () => {
  const prompt = message(1, 'Start')
  const before = [prompt, work([first])]
  const after = [prompt, work([first, second])]
  const patch = diffTimeline(before, after)

  expect(patch).toEqual([
    {
      _tag: 'Steps',
      entry: 1,
      work: { sequence: 2, startedAt: 0, finishedAt: null, open: true },
      at: 1,
      remove: 0,
      insert: [second],
    },
  ])

  const patched = patchTimeline(before, patch)

  expect(patched).toEqual(after)
  expect(patched?.[0]).toBe(prompt)
})

test('a patch closes a work block, drops a hidden step and moves a queued message', () => {
  const before = [message(1, 'Start'), work([first, second]), message(9, 'Queued')]
  const after = [message(1, 'Start'), work([second], 5), message(4, 'Answer'), message(9, 'Queued')]

  expect(patchTimeline(before, diffTimeline(before, after))).toEqual([
    message(1, 'Start'),
    work([second], 5),
    message(4, 'Answer'),
    message(9, 'Queued'),
  ])
})

test('a patch that does not fit the held timeline is refused', () => {
  const before = [message(1, 'Start'), work([first])]
  const patch = diffTimeline(before, [message(1, 'Start'), work([first, second])])

  expect(patchTimeline([message(1, 'Start')], patch)).toBeUndefined()
  expect(patchTimeline([message(1, 'Start'), work([])], patch)).toBeUndefined()
  expect(patchTimeline([message(1, 'Start'), message(2, 'Other')], patch)).toBeUndefined()
})

test('several edits address the held timeline and keep every unchanged entry', () => {
  const before = [message(1, 'One'), work([first]), message(4, 'Four'), message(5, 'Five')]

  const patched = patchTimeline(before, [
    { _tag: 'Entries', at: 0, remove: 1, insert: [] },
    {
      _tag: 'Steps',
      entry: 1,
      work: { sequence: 2, startedAt: 0, finishedAt: null, open: true },
      at: 1,
      remove: 0,
      insert: [second],
    },
    { _tag: 'Entries', at: 3, remove: 1, insert: [message(6, 'Six'), message(7, 'Seven')] },
  ])

  expect(patched).toEqual([
    work([first, second]),
    message(4, 'Four'),
    message(6, 'Six'),
    message(7, 'Seven'),
  ])

  expect(patched?.[1]).toBe(before[2])
})

test('removing an early entry while a reply arrives sends only the reply', () => {
  const middle = [message(3, 'Three'), message(4, 'Four'), message(5, 'Five')]
  const before = [message(1, 'One'), message(2, 'Two'), ...middle]
  const after = [message(1, 'One'), ...middle, message(6, 'Six')]
  const patch = diffTimeline(before, after)

  expect(patch).toEqual([
    { _tag: 'Entries', at: 1, remove: 1, insert: [] },
    { _tag: 'Entries', at: 5, remove: 0, insert: [message(6, 'Six')] },
  ])

  expect(patchTimeline(before, patch)).toEqual(after)
})
