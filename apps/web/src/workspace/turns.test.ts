import { expect, test } from 'bun:test'

import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { imageAttachment } from '../../../../packages/agent-loop/src/attachment.fixture.ts'
import { latestTurn, turnPreviews } from './turns.ts'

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

test('starts a turn at a continuation so the timeline follows it', () => {
  const timeline: ThreadDetail['timeline'] = [
    message(2, 'User', 'Fix the rounding.'),
    { _tag: 'RunStopped', sequence: 3, cause: 'Cancelled' },
    { _tag: 'RunContinued', sequence: 5 },
    message(7, 'Assistant', 'It rounds once now.'),
  ]

  expect(latestTurn(timeline)).toBe(5)

  expect(turnPreviews(timeline)).toEqual([
    { sequence: 2, prompt: 'Fix the rounding.', reply: null },
    { sequence: 5, prompt: 'Run continued.', reply: 'It rounds once now.' },
  ])
})

test('labels an automatic continuation in the navigator without starting a turn for the notice', () => {
  const timeline: ThreadDetail['timeline'] = [
    { _tag: 'BackgroundFinished', sequence: 4, name: 'Build', status: 'completed' },
    { _tag: 'RunContinued', sequence: 5, background: true },
    message(6, 'Assistant', 'Build passed.'),
  ]

  expect(turnPreviews(timeline)).toEqual([
    {
      sequence: 5,
      prompt: 'Run resumed automatically after a background command finished.',
      reply: 'Build passed.',
    },
  ])
})

test('names the images of a turn that has no text', () => {
  const timeline: ThreadDetail['timeline'] = [
    {
      ...message(1, 'User', ''),
      attachments: [imageAttachment, { ...imageAttachment, name: 'chart.png' }],
    },
  ]

  expect(turnPreviews(timeline)).toEqual([
    { sequence: 1, prompt: 'calibration.png, chart.png', reply: null },
  ])
})
