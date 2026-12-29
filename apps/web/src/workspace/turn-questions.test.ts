import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

import { turnQuestions } from './turn-questions.ts'

const message = (sequence: number, role: 'User' | 'Agent', text: string) =>
  ({ _tag: 'Message', sequence, role, text, sentAt: null }) as const

const request = InputId.make('review')
const peer = ThreadId.make('peer')

const questionAt = (timeline: ReadonlyArray<TimelineEntry>, at: number) =>
  turnQuestions(timeline).find(({ turn }) => turn === at)

test('continues the accepted request of an agent', () => {
  const timeline: ReadonlyArray<TimelineEntry> = [
    message(1, 'User', 'Start here.'),
    message(3, 'Agent', 'Check the API.'),
    { _tag: 'RunContinued', sequence: 5 },
  ]

  expect(questionAt(timeline, 5)).toEqual({ turn: 5, sequence: 3, text: 'Check the API.' })
})

test('returns a request outcome to the question that sent the request', () => {
  const timeline: ReadonlyArray<TimelineEntry> = [
    message(1, 'User', 'Ask for a review.'),
    {
      _tag: 'ThreadRequest',
      sequence: 2,
      request,
      target: peer,
      text: 'Review it.',
      sentAt: null,
      status: 'completed',
    },
    message(4, 'User', 'Fix the title.'),
    {
      ...message(6, 'Agent', 'Reviewed.'),
      origin: { thread: peer, request, kind: 'Outcome' },
    },
    { _tag: 'RunContinued', sequence: 8 },
  ]

  expect(questionAt(timeline, 6)).toEqual({ turn: 6, sequence: 1, text: 'Ask for a review.' })
  expect(questionAt(timeline, 8)).toEqual({ turn: 8, sequence: 1, text: 'Ask for a review.' })
})

test('names no question when background work can belong to the user or to an agent', () => {
  const start = message(1, 'User', 'Watch the build.')
  const wake: TimelineEntry = { _tag: 'RunContinued', sequence: 5, background: true }

  expect(questionAt([start, wake], 5)).toEqual({ turn: 5, sequence: 1, text: 'Watch the build.' })
  expect(questionAt([start, message(3, 'Agent', 'Check the API.'), wake], 5)).toBeUndefined()
})
