import { expect, test } from 'bun:test'

import { Story } from 'effect/ui/testing'

import { ThreadFind, ThreadFindEvents, ThreadFindMessage } from './ThreadFind.ts'

const typed = (query: string) =>
  Story.start(ThreadFind, { timeline: [], worker: false, complete: true, request: 0 })
    .send(ThreadFindMessage.EditedQuery({ query }))
    .emitted(ThreadFindEvents.ChangedSearch({ searching: true }))

const found = (edits: number, steps: number, index: number, count: number) =>
  ThreadFindMessage.FoundMatches({ edits, steps, matches: { index, count } })

test('announces each search and step once and stays silent while a stream adds matches', () => {
  const story = typed('a').send(found(1, 0, 0, 3))

  expect(story.model.announced.text).toBe('1 of 3')

  story.send(found(1, 0, 0, 4))

  expect(story.model.matches).toEqual({ index: 0, count: 4 })

  expect(story.model.announced.text).toBe('1 of 3')

  story.send(ThreadFindMessage.SteppedMatch({ by: 1 })).send(found(1, 1, 1, 4))

  expect(story.model.announced.text).toBe('2 of 4')
})

test('ignores the result of an older query and counts steps taken before the first result', () => {
  const story = typed('a')
    .send(ThreadFindMessage.EditedQuery({ query: 'ab' }))
    .send(found(1, 0, 0, 9))

  expect(story.model.matches).toBeNull()

  story.send(ThreadFindMessage.SteppedMatch({ by: 1 }))

  expect(story.model.steps).toBe(1)
})
