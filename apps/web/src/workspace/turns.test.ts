import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { RoomId } from '@harness/contracts/room'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { imageAttachment } from '../../../../packages/agent-loop/src/attachment.fixture.ts'
import { latestTurn, replySlots, turnPreviews } from './turns.ts'

const message = (sequence: number, role: 'User' | 'Assistant' | 'Agent', text: string) =>
  ({ _tag: 'Message', sequence, role, text, sentAt: null }) as const

test('reading room posts keeps the current turn and the slot of the streaming and saved reply', () => {
  const timeline: ThreadDetail['timeline'] = [
    message(2, 'User', 'Check the report.'),
    {
      _tag: 'RoomPosts',
      sequence: 4,
      room: RoomId.make('billing'),
      older: 0,
      posts: [{ sequence: 18, author: null, text: 'Run the audit.', postedAt: 100 }],
    },
  ]

  expect(latestTurn(timeline)).toBe(2)
  expect(replySlots(timeline).next).toBe(2)
  expect(replySlots([...timeline, message(5, 'Assistant', 'Done.')]).saved.get(5)).toBe(2)
})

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

test('keeps consecutive messages to a running agent in the turn of the first one', () => {
  const work = [message(1, 'User', 'Fix the rounding.'), message(2, 'Assistant', 'Reading.')]
  const paid = message(3, 'User', 'Skip paid invoices.')
  const tests = message(4, 'User', 'Add a test.')

  expect(latestTurn([...work, { ...paid, queued: true }, { ...tests, queued: true }])).toBe(3)
  expect(latestTurn([...work, { ...paid, joined: true }, { ...tests, joined: true }])).toBe(3)

  expect(
    latestTurn([
      ...work,
      { ...paid, joined: true },
      message(4, 'Assistant', 'Skipped.'),
      { ...tests, sequence: 5, queued: true },
    ]),
  ).toBe(5)
})

test('follows an agent turn only on acceptance and names its sender in the preview', () => {
  const user = message(1, 'User', 'Keep going.')

  const agent = {
    ...message(3, 'Agent', 'Check the API.'),
    origin: { thread: ThreadId.make('client'), request: InputId.make('review'), kind: 'Request' },
  } as const

  expect(latestTurn([user, { ...agent, sequence: 2, queued: true }])).toBe(1)
  expect(latestTurn([user, agent])).toBe(3)

  expect(turnPreviews([user, agent, message(4, 'Assistant', 'Checked.')])).toEqual([
    { sequence: 1, prompt: 'Keep going.', reply: null },
    { sequence: 3, prompt: 'Request from client: Check the API.', reply: 'Checked.' },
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

test('a report keeps the slot of the reply that streams around it', () => {
  const timeline: ThreadDetail['timeline'] = [
    message(2, 'User', 'Check the import.'),
    { ...message(4, 'Assistant', 'The import works.'), report: true },
  ]

  expect(replySlots(timeline).next).toBe(2)
  expect(replySlots([...timeline, message(5, 'Assistant', 'Done.')]).saved.get(5)).toBe(2)
})
