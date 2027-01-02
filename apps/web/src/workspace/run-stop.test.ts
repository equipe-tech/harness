import { expect, test } from 'bun:test'

import { unrecordedStopText } from './run-stop.ts'

test('reports an unobserved run only when the current turn lacks a stop notice', () => {
  const failed = { status: 'Failed' } as const
  const reply = { _tag: 'Message', role: 'Assistant', sentAt: null, final: true } as const

  expect(
    unrecordedStopText({ ...failed, timeline: [{ ...reply, sequence: 1, text: 'Looking.' }] }),
  ).toBe('The run stopped before it finished.')

  expect(
    unrecordedStopText({
      ...failed,
      timeline: [{ _tag: 'RunStopped', sequence: 2, cause: 'Failed' }],
    }),
  ).toBeUndefined()
})

test('a failed run keeps its own notice when the user stops the thread with a message queued', () => {
  const queued = { _tag: 'Message', role: 'User', sentAt: null, queued: true } as const

  expect(
    unrecordedStopText({
      status: 'Failed',
      stopSequence: 9,
      timeline: [
        { _tag: 'RunStopped', sequence: 7, cause: 'Failed' },
        { _tag: 'ThreadStopped', sequence: 9 },
        { ...queued, sequence: 8, text: 'Continue.' },
      ],
    }),
  ).toBeUndefined()
})
