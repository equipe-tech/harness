import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { responseForkPoint } from './fork-point.ts'
import { sequenced } from './thread-events.test-utils.ts'

const runId = RunId.make('run')
const later = RunId.make('later')

const said = (text: string, response: string, run = runId): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId: run,
  responseId: ResponseId.make(response),
  item: { _tag: 'AssistantText', text },
})

const accepted = (run = runId): ThreadEventData => ({
  _tag: 'InputAccepted',
  inputId: InputId.make(`input-${run}`),
  runId: run,
})

const ended = (run = runId): ThreadEventData => ({ _tag: 'RunEnded', runId: run })

const point = (events: ReadonlyArray<ThreadEventData>, sequence: number) =>
  responseForkPoint(sequenced(events), sequence)

test('maps the last response of a settled run to the end of that run', () => {
  const settled = [accepted(), said('Looking.', 'first'), said('Done.', 'last'), ended()]
  const next = [accepted(later), said('More.', 'more', later)]

  expect(point([...settled, ...next], 3)).toBe(4)
  expect(point([...settled, ...next], 2)).toBeUndefined()
  expect(point([...settled, ...next], 1)).toBeUndefined()
  expect(point([...settled, ...next], 6)).toBeUndefined()
})

test('keeps a fork point for a failed or cancelled run and none for a paused one', () => {
  const reply = [accepted(), said('Partly done.', 'last')]

  expect(point([...reply, { _tag: 'RunCancelled', runId }], 2)).toBe(3)

  expect(
    point(
      [
        ...reply,
        { _tag: 'RunEnded', runId, failure: { reason: 'InvalidRequest', message: 'No.' } },
      ],
      2,
    ),
  ).toBe(3)

  expect(
    point([...reply, { _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'No.' }], 2),
  ).toBeUndefined()
})
