import { expect, test } from 'bun:test'

import { ObjectiveId } from '@harness/contracts/board'
import { InputId, RoomId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { peerQuestion as startQuestion } from './peer-proposal.fixture.ts'
import {
  coordinationScope,
  latestDecision,
  planningOrigin,
  unattendedRequests,
} from './run-authority.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { messageInputId, taskInputId } from './worker-input-id.ts'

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

const audience = {
  room: RoomId.make('room'),
  group: 'group',
  project: '/project',
  members: [coordinator],
} as const

const question = {
  _tag: 'QuestionAsked',
  runId,
  toolCallId: ToolCallId.make('invite'),
  team: { _tag: 'Open', audience },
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

const decisions = (...events: ReadonlyArray<ThreadEventData>) => plan(...events)?.decisions

test('only the exact saved team question of the open run counts as an approval', () => {
  expect(decisions(question, approval)).toEqual([
    { proposal: question.team, inputId: approval.inputId, action: 'Approved' },
  ])

  expect(decisions(question, { ...approval, teamQuestionSequence: 2 })).toEqual([])
  expect(decisions(question, { ...approval, toolCallId: ToolCallId.make('other') })).toEqual([])
  expect(decisions({ ...question, runId: RunId.make('other') }, approval)).toEqual([])
  expect(plan(question, approval, { _tag: 'RunCancelled', runId })).toBeUndefined()
  expect(plan(question, approval, ...input('replacement', {}, RunId.make('new')))).toBeUndefined()
})

test('a refusal reaches later runs until the user writes, unlike an approval', () => {
  const later = RunId.make('later')

  const refusal = {
    ...approval,
    text: 'Share with the group?\nChosen: "Keep it unchanged"',
    reply: { _tag: 'Answered', answers: [{ choices: ['Keep it unchanged'] }] },
  } as const

  const woken = (answer: ThreadEventData, ...events: ReadonlyArray<ThreadEventData>) =>
    planningOrigin(
      sequenced([
        ...input('plan'),
        question,
        answer,
        { _tag: 'RunEnded', runId },
        ...events,
        ...input('outcome', granted, later),
      ]),
      coordinator,
      later,
    )?.decisions.map(({ action }) => action)

  const asked = { ...refusal, toolCallId: ToolCallId.make('ask'), teamQuestionSequence: 9 }

  expect(woken(refusal)).toEqual(['Declined'])
  expect(woken(refusal, asked)).toEqual(['Declined'])
  expect(woken(refusal, ...input('more', {}, RunId.make('next')))).toEqual([])
  expect(woken(approval)).toEqual([])
})

test('a pause and a message that waits in it leave the run of the user on the Board', () => {
  const pause = { _tag: 'RunPaused', runId, reason: 'InvalidRequest', message: 'Offline.' } as const
  const origin = { kind: 'User', inputId: 'plan', messagedAt: 0, mayCoordinate: true }

  expect(plan(pause)).toMatchObject(origin)
  expect(plan(pause, ...input('private').slice(0, 1))).toMatchObject(origin)
})

test('an input that a coordinator sends to its worker never counts as a message of the user', () => {
  const call = ToolCallId.make('call')

  for (const inputId of [taskInputId(call), messageInputId(call)]) {
    expect(planningOrigin(sequenced(input(inputId)), coordinator, runId)).toBeUndefined()
  }
})

const peerQuestion = {
  ...question,
  toolCallId: ToolCallId.make('start'),
  team: { _tag: 'Peers', audience, limit: 8 },
  questions: [startQuestion],
} as const

const start = {
  ...approval,
  toolCallId: peerQuestion.toolCallId,
  inputId: InputId.make('start-reply'),
  text: 'Start a reviewer?\nChosen: "Start these peers"',
  reply: { _tag: 'Answered', answers: [{ choices: ['Start these peers'] }] },
} as const

const typed = {
  ...start,
  text: 'Start a reviewer?\nOwn answer: "Start these peers"',
  reply: { _tag: 'Answered', answers: [{ choices: [], text: 'Start these peers' }] },
} as const

const refusal = {
  ...start,
  text: 'Start a reviewer?\nChosen: "Do not start them"',
  reply: { _tag: 'Answered', answers: [{ choices: ['Do not start them'] }] },
} as const

test('only the exact structured peer reply approves new agents, never a group choice or free text', () => {
  expect(decisions(peerQuestion, start)).toMatchObject([
    { proposal: { _tag: 'Peers' }, action: 'Approved' },
  ])

  expect(decisions({ ...question, team: peerQuestion.team }, approval)).toEqual([])
  expect(decisions({ ...peerQuestion, team: question.team }, start)).toEqual([])
  expect(decisions(peerQuestion, { ...start, text: 'Start these peers' })).toEqual([])
  expect(decisions(peerQuestion, typed)).toMatchObject([{ action: 'Revise' }])
  expect(decisions(peerQuestion, refusal)).toMatchObject([{ action: 'Declined' }])
})

test('each kind of proposal keeps its own decision, and an answer counts for its own question only', () => {
  const second = { ...start, teamQuestionSequence: 5 }
  const both = decisions(question, approval, peerQuestion, second) ?? []

  expect(latestDecision(both, 'Open')?.inputId).toBe(approval.inputId)
  expect(latestDecision(both, 'Peers')?.inputId).toBe(start.inputId)
  expect(latestDecision(both, 'Recover')).toBeUndefined()

  expect(decisions(question, approval, peerQuestion, start)).toMatchObject([
    { proposal: { _tag: 'Open' } },
  ])

  expect(
    decisions(question, approval, peerQuestion, { ...second, reply: { _tag: 'Dismissed' } }),
  ).toMatchObject([{ proposal: { _tag: 'Open' } }])
})

test('a new message of the user clears a refusal but keeps what the user approved', () => {
  const refused = { ...refusal, teamQuestionSequence: 5 }
  const before = [question, approval, peerQuestion, refused]

  expect(decisions(...before)?.map(({ action }) => action)).toEqual(['Approved', 'Declined'])

  expect(decisions(...before, ...input('message'))).toEqual([
    { proposal: question.team, inputId: approval.inputId, action: 'Approved' },
  ])

  expect(decisions(...before, ...input('outcome', granted))).toHaveLength(2)
})
