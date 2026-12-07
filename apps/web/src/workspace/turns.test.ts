import { expect, test } from 'bun:test'

import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { turnPreviews } from './turns.ts'

const message = (sequence: number, role: 'User' | 'Assistant', text: string) =>
  ({ _tag: 'Message', sequence, role, text, sentAt: null }) as const

test('previews each turn with its prompt and the last reply of the turn', () => {
  const timeline: ThreadDetail['timeline'] = [
    message(1, 'Assistant', 'Ready.'),
    message(2, 'User', 'Fix   the\nrounding.'),
    message(3, 'Assistant', 'Reading the totals.'),
    { _tag: 'RunStopped', sequence: 4, cause: 'Cancelled' },
    message(5, 'Assistant', 'It rounds once now.'),
    message(6, 'User', 'Ship it.'),
  ]

  expect(turnPreviews(timeline)).toEqual([
    { sequence: 2, prompt: 'Fix the rounding.', reply: 'It rounds once now.' },
    { sequence: 6, prompt: 'Ship it.', reply: null },
  ])
})
