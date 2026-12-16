import { expect, test } from 'bun:test'

import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { quotaPause } from './quota-pause.ts'

const runId = RunId.make('limited')

const history = (...events: ReadonlyArray<ThreadEventData>) =>
  events.map((event, index) => ({ ...event, sequence: index + 1, recordedAt: null }))

test('keeps a usage limit pause resumable when a steer for the paused run is queued before it', () => {
  const events = history(
    {
      _tag: 'InputQueued',
      inputId: InputId.make('work'),
      text: 'Work',
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
    },
    { _tag: 'InputAccepted', inputId: InputId.make('work'), runId },
    { _tag: 'ProviderAccountBound', account: 'work', runId },
    {
      _tag: 'InputQueued',
      inputId: InputId.make('correction'),
      text: 'Only check the totals.',
      delivery: 'Interrupt',
      steerRunId: runId,
      attachments: [],
      mentions: [],
    },
    { _tag: 'RunPaused', runId, reason: 'UsageLimitReached', message: 'Limited.' },
  )

  expect(quotaPause(events)).toEqual({ account: 'work', runId, stopSequence: 5 })
})
