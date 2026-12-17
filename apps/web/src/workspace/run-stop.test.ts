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
