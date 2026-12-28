import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { coordinationScope, unattendedRequests } from './run-authority.ts'
import { sequenced } from './thread-events.test-utils.ts'

type Queued = Extract<ThreadEventData, { _tag: 'InputQueued' }>

const runId = RunId.make('run')
const origin = { thread: ThreadId.make('peer'), request: InputId.make('job') }

const input = (
  id: string,
  fields: Partial<Queued> = {},
  run = runId,
): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'InputQueued',
    inputId: InputId.make(id),
    text: '',
    delivery: 'FollowUp',
    attachments: [],
    mentions: [],
    ...fields,
  },
  { _tag: 'InputAccepted', inputId: InputId.make(id), runId: run },
]

const outcome = { origin: { ...origin, kind: 'Outcome' } } as const
const request = { origin: { ...origin, kind: 'Request' } } as const
const granted = { ...outcome, mayCoordinate: true } as const

test.each([
  { name: 'a user message', saved: input('user'), scope: 'Full' },
  { name: 'a request of another thread', saved: input('incoming', request), scope: 'Notices' },
  { name: 'an outcome with saved authority', saved: input('wake', granted), scope: 'Full' },
  { name: 'an outcome of an older build', saved: input('wake', outcome), scope: undefined },
  {
    name: 'a Continue without saved authority',
    saved: input('continue', { continuation: true }),
    scope: undefined,
  },
  {
    name: 'a Continue of a requested run',
    saved: input('continue', { continuation: true, mayNotify: true }),
    scope: 'Notices',
  },
  {
    name: 'outcomes that do not all have authority',
    saved: [...input('first', granted), ...input('second', outcome)],
    scope: undefined,
  },
  {
    name: 'a request that the user then steers',
    saved: [...input('incoming', request), ...input('steer')],
    scope: 'Notices',
  },
  {
    name: 'a Continue of an older build in an open user run',
    saved: [...input('user'), ...input('continue', { continuation: true })],
    scope: 'Full',
  },
  {
    name: 'a Continue in an open run of another thread',
    saved: [...input('incoming', request), ...input('continue', { continuation: true })],
    scope: 'Notices',
  },
  {
    name: 'background work without saved authority in a user run',
    saved: [...input('user'), ...input('follow', { continuation: true, background: [] })],
    scope: undefined,
  },
  { name: 'an unknown origin', saved: [{ _tag: 'RunEnded', runId } as const], scope: undefined },
])('coordination after $name is $scope', ({ saved, scope }) => {
  expect(coordinationScope(sequenced(saved), runId)).toBe(scope)
})

const sent = (request: string, run = runId): ThreadEventData => ({
  _tag: 'ThreadRequested',
  runId: run,
  toolCallId: ToolCallId.make('send-' + request),
  target: ThreadId.make('client'),
  request: InputId.make(request),
  text: '',
  notify: true,
})

test('counts only requests of woken runs since the user last wrote or answered', () => {
  const user = RunId.make('user')

  const woken = [
    ...input('start', {}, user),
    sent('own', user),
    ...input('wake', granted),
    sent('one'),
  ]

  const answered: ReadonlyArray<ThreadEventData> = [
    ...woken,
    {
      _tag: 'QuestionAnswered',
      runId,
      toolCallId: ToolCallId.make('ask'),
      inputId: InputId.make('answer'),
      text: 'Yes',
    },
    sent('two'),
  ]

  expect(unattendedRequests(sequenced([...woken, sent('two')]))).toBe(2)
  expect(unattendedRequests(sequenced(answered))).toBe(1)
  expect(unattendedRequests(sequenced([...woken, ...input('more', {}, user)]))).toBe(0)
})
