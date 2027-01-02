import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { sequenced } from './thread-events.test-utils.ts'
import { initialRunInput, isQueueHeld, queuedMessages } from './thread-projections.ts'

type Queued = Extract<ThreadEventData, { _tag: 'InputQueued' }>

const runId = RunId.make('run')

const input = (id: string, fields: Partial<Queued> = {}): ThreadEventData => ({
  _tag: 'InputQueued',
  inputId: InputId.make(id),
  text: id,
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
  ...fields,
})

const message = (id: string, position: number, item = id) =>
  input(id, {
    delivery: 'FollowUp',
    queue: { item: InputId.make(item), version: InputId.make(item), position },
  })

const completion = (id: string) =>
  input(id, { delivery: 'FollowUp', background: [{ id: 1, status: 'completed' }] })

const agent = (id: string) =>
  input(id, {
    delivery: 'FollowUp',
    origin: { thread: ThreadId.make('lead'), request: InputId.make(id), kind: 'Request' },
  })

const accepted = (id: string): ThreadEventData => ({
  _tag: 'InputAccepted',
  inputId: InputId.make(id),
  runId,
})

const replaced = (id: string, by: string): ThreadEventData => ({
  _tag: 'InputWithdrawn',
  inputId: InputId.make(id),
  replacedBy: InputId.make(by),
})

const running = [input('first'), accepted('first')]
const ended: ThreadEventData = { _tag: 'RunEnded', runId }
const cancelled: ThreadEventData = { _tag: 'RunCancelled', runId }

const admitted = (events: ReadonlyArray<ThreadEventData>) =>
  initialRunInput(sequenced(events)).map(({ inputId }): string => inputId)

const moved = [
  ...running,
  message('old', 10),
  message('later', 20),
  message('later-moved', 9, 'later'),
  replaced('later', 'later-moved'),
]

test('delivers queued messages one at a time in their manual order', () => {
  expect(queuedMessages(sequenced(moved)).map(({ text }) => text)).toEqual(['later-moved', 'old'])
  expect(admitted([...moved, ended])).toEqual(['later-moved'])
})

test('interleaves completions and messages by the time each was first requested', () => {
  expect(admitted([...running, completion('early'), ...moved.slice(2), ended])).toEqual(['early'])
  expect(admitted([...moved, completion('late'), ended])).toEqual(['later-moved'])
})

test('runs an interrupt before the messages that were already queued', () => {
  expect(admitted([...moved, input('urgent'), ended])).toEqual(['urgent'])
})

test('a stop holds the queue until the user sends again, and an agent message does not release it', () => {
  const stopped = [...running, message('held', 10), cancelled]

  expect(isQueueHeld(sequenced(stopped))).toBe(true)
  expect(admitted(stopped)).toEqual([])
  expect(admitted([...stopped, agent('check')])).toEqual(['check'])

  const resumed = [...stopped, input('resume')]

  expect(admitted(resumed)).toEqual(['resume'])
  expect(admitted([...resumed, accepted('resume'), ended])).toEqual(['held'])
})

test('a failed run holds the queue and a completed one delivers it', () => {
  const queued = [...running, message('next', 10)]

  const failed: ThreadEventData = {
    ...ended,
    failure: { reason: 'BillingRestricted', message: 'Denied.' },
  }

  expect(admitted([...queued, failed])).toEqual([])
  expect(admitted([...queued, ended])).toEqual(['next'])
})
