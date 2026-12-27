import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'

import type { AppendResult } from '../../../../packages/agent-loop/src/database-protocol.ts'
import { makeInsertCheck } from './insert-attempts.ts'

const threadId = ThreadId.make('left')
const event = { _tag: 'RunEnded', runId: RunId.make('run') } as const

const rejected: AppendResult = {
  _tag: 'Rejected',
  error: { message: 'refused', operation: 'execute' },
}

const committed: AppendResult = {
  _tag: 'Committed',
  receipts: [1, 2, 3].map((sequence) => ({
    sequence: ThreadSequence.make(sequence),
    recordedAt: 1,
  })),
}

const check = (result: AppendResult, attempts: ReadonlyArray<boolean>) => {
  const inserts = makeInsertCheck()

  for (const failed of attempts) {
    inserts.attempted({ threadId, failed })
  }

  inserts.verify([{ threadId, events: [event, event, event], recordedAt: 1 }], [result])

  return inserts.totals()
}

test.each([
  ['a commit', committed, [false, false, false], { attempted: 3, failed: 0, skipped: 0 }],
  [
    'a superseded member',
    { _tag: 'Superseded' } as const,
    [],
    { attempted: 0, failed: 0, skipped: 3 },
  ],
  ['a rejected preparation', rejected, [], { attempted: 0, failed: 0, skipped: 3 }],
  ['a refused second insert', rejected, [false, true], { attempted: 2, failed: 1, skipped: 1 }],
  [
    'a failure after the last insert',
    rejected,
    [false, false, false],
    { attempted: 3, failed: 0, skipped: 0 },
  ],
])('%s explains its inserts', (_, result, attempts, totals) => {
  expect(check(result, attempts)).toEqual(totals)
})

test.each([
  ['an unobserved insert', committed, [false, false]],
  ['a commit after a failed insert', committed, [false, false, true]],
  ['an insert for a superseded member', { _tag: 'Superseded' } as const, [false]],
  ['a rejection between two inserts', rejected, [false, false]],
  ['an insert after a failure', rejected, [true, false]],
])('%s stops the replay', (_, result, attempts) => {
  expect(() => check(result, attempts)).toThrow(`Timed ${attempts.length} event inserts for left`)
})
