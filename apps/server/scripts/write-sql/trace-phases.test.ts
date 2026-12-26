import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { turnCommits } from '../thread-history-workload.ts'
import { splitPhases } from './trace-phases.ts'
import type { TraceStep } from './writer-trace.ts'

const append = (
  thread: string,
  events: ReadonlyArray<ThreadEventData>,
  tag: 'Committed' | 'Superseded' = 'Committed',
): TraceStep => ({
  _tag: 'Append',
  group: [{ threadId: ThreadId.make(thread), events, recordedAt: 1 }],
  outcomes: [
    tag === 'Committed'
      ? {
          _tag: tag,
          receipts: events.map((_, index) => ({
            sequence: ThreadSequence.make(index + 1),
            recordedAt: 1,
          })),
        }
      : { _tag: tag },
  ],
})

const turn = (thread: string, index: number) =>
  turnCommits(index).map(({ events }) => append(thread, events))

const cold = [...turn('left', 1), ...turn('right', 1)]
const complete = [...cold, ...turn('left', 2), ...turn('right', 2)]

const failed = append('right', [
  {
    _tag: 'RunEnded',
    runId: RunId.make('run-2'),
    failure: { reason: 'ThreadStoreFailed', message: 'stopped' },
  },
])

test('the warm phase starts after the first completed turn on every thread', () => {
  const phases = splitPhases(complete, ['--threads', '2', '--turns', '1'])

  expect([phases.cold.length, phases.warm.length]).toEqual([8, 8])
})

test.each([
  ['the opening of a warm turn', [...cold, ...turn('left', 2), ...turn('right', 2).slice(0, 1)]],
  ['a warm turn on one thread only', [...cold, ...turn('left', 2)]],
  ['a third turn without an end', [...complete, ...turn('right', 3).slice(0, 3)]],
  ['a failed warm turn', [...complete.slice(0, -1), failed]],
  [
    'a turn end that the writer did not save',
    [
      ...complete.slice(0, -1),
      append('right', [{ _tag: 'RunEnded', runId: RunId.make('run-2') }], 'Superseded'),
    ],
  ],
])('%s is not a completed warm phase', (_, steps) => {
  expect(() => splitPhases(steps, [])).toThrow('needs a second turn that ends on every thread')
})

test.each([
  ['3 turns on 2 threads', ['--threads', '2', '--turns', '2']],
  ['2 turns on 3 threads', ['--threads', '3', '--turns', '1']],
  ['2 turns on 1 threads', ['--turns', '2']],
])('a trace of two turns on two threads does not satisfy %s', (requested, flags) => {
  expect(() => splitPhases(complete, flags)).toThrow(`asked for ${requested}`)
})

test('one thread counts its cold turn in the requested turns', () => {
  const steps = [...turn('left', 1), ...turn('left', 2)]

  expect(splitPhases(steps, ['--turns', '2']).warm).toHaveLength(4)
})
