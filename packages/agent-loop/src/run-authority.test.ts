import { expect, test } from 'bun:test'

import { ObjectiveId } from '@harness/contracts/board'
import { InputId, RoomId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { coordinationScope, planningOrigin, unattendedRequests } from './run-authority.ts'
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
  {
    name: 'a team request with a conflicting saved grant',
    saved: input('job', {
      origin: { ...request.origin, invitation: ObjectiveId.make('review') },
      mayCoordinate: true,
    }),
    scope: 'Notices',
  },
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

const coordinator = ThreadId.make('member')

const question = {
  _tag: 'QuestionAsked',
  runId,
  toolCallId: ToolCallId.make('invite'),
  team: {
    inputId: InputId.make('plan'),
    goal: 'Upgrade imports',
    criteria: 'Check imports',
    audience: {
      room: RoomId.make('room'),
      group: 'group',
      project: '/project',
      members: [coordinator],
      sequence: 0,
      revision: 1,
    },
  },
  questions: [
    {
      question: 'Share with the group?',
      field: 'SingleChoice',
      options: [{ label: 'Use this group' }, { label: 'Keep it unchanged' }],
      preview: 'Upgrade imports',
    },
  ],
} as const

const approval = {
  _tag: 'QuestionAnswered',
  runId,
  toolCallId: ToolCallId.make('invite'),
  inputId: InputId.make('reply'),
  teamQuestionSequence: 3,
  text: 'Share with the group?\nChosen: "Use this group"',
  reply: { _tag: 'Answered', answers: [{ choices: ['Use this group'] }] },
} as const

const plan = (...events: ReadonlyArray<ThreadEventData>) =>
  planningOrigin(sequenced([...input('plan'), ...events]), coordinator, runId)

test('only the original user run with the exact saved team question retains its approval', () => {
  expect(plan(question, approval)).toMatchObject({
    kind: 'User',
    approval: { goal: 'Upgrade imports' },
  })

  expect(plan(question, { ...approval, teamQuestionSequence: 2 })).toBeUndefined()

  expect(plan(question, { ...approval, toolCallId: ToolCallId.make('other') })).toBeUndefined()

  expect(plan({ ...question, runId: RunId.make('other') }, approval)).toBeUndefined()

  const other = { ...question.team, inputId: InputId.make('other') }

  expect(plan({ ...question, team: other }, approval)).toBeUndefined()

  const audience = { ...question.team.audience, members: [ThreadId.make('peer')] } as const

  expect(plan({ ...question, team: { ...question.team, audience } }, approval)).toBeUndefined()

  expect(plan(question, approval, { _tag: 'RunCancelled', runId })).toBeUndefined()

  expect(plan(question, approval, ...input('replacement', {}, RunId.make('new')))).toBeUndefined()
})

test('a queued private message stops a paused origin before a second input is accepted', () => {
  const pause = { _tag: 'RunPaused', runId, reason: 'InvalidRequest', message: 'Offline.' } as const

  expect(plan(pause)).toEqual({ kind: 'User', source: null, inputId: InputId.make('plan') })

  expect(plan(pause, ...input('private').slice(0, 1))).toBeUndefined()

  expect(plan({ ...pause, pendingEnd: 'CommandSessionClosure' })).toBeUndefined()
})
