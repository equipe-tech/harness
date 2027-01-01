import { expect, test } from 'bun:test'

import { ObjectiveId } from '@harness/contracts/board'
import { InputId, RoomId, ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  agentLoopLayer,
  exec,
  loopLayer,
  responseEnded,
  runAndRead,
  runWithDelegation,
  scriptedProvider,
  signal,
  stop,
  submitAndRead,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { roomScenario } from './room-posts.fixture.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadCoordination } from './thread-coordination.ts'
import { projectPendingQuestion, teamQuestionId } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'

const goal = { goal: 'Repair imports', criteria: 'An empty file imports successfully.' }
const receipt = { objective: ObjectiveId.make('import'), revision: 1 }

const plan = {
  revision: 1,
  action: { _tag: 'Create', title: 'Fix parser', expected: 'Empty files pass', needs: [] },
}

const proposal = {
  ...goal,
  inputId: InputId.make('original'),
  audience: {
    project: 'project',
    group: 'group',
    room: RoomId.make('room'),
    members: [thread, ThreadId.make('peer')],
    sequence: 3,
    revision: 2,
  },
} as const

const question = {
  question: 'Share the plan with this group?',
  field: 'SingleChoice',
  options: [{ label: 'Use this group' }, { label: 'Keep it unchanged' }],
  preview: 'Repair imports with the Build group.',
} as const

const coordinating = (service: ThreadCoordination['Service']) =>
  Layer.merge(TaskDelegation.layer(), Layer.succeed(ThreadCoordination, service))

const open = (id: string) => toolCall('open_team', id, goal)
const opening = () => Stream.make(open('open'), responseEnded('ToolUse'))
const ask = () => toolCall('ask', 'ordinary', { questions: [{ question: 'Which file?' }] })

test('a stream missing its end fails the proposed opening before retrying without a prompt', async () => {
  const proposed = Deferred.makeUnsafe<void>()
  const provider = scriptedProvider([() => Stream.make(open('proposal')), stop])

  const service = coordinating({
    allowed: () => Effect.succeed('Room'),
    execute: () => Effect.die('Unexpected ordinary call'),
    openTeam: () =>
      signal(proposed).pipe(Effect.as({ _tag: 'Confirm', question, proposal } as const)),
  })

  const events = await runWithDelegation(
    provider,
    service,
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'Plan the fix.', 'Interrupt', proposal.inputId)

      const running = yield* Effect.forkChild(runAndRead)

      yield* Deferred.await(proposed)

      yield* TestClock.adjust('3 seconds')

      return yield* Fiber.join(running)
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(events.filter((event) => event._tag === 'ResponseRetryScheduled')).toMatchObject([
    { reason: 'MissingResponseEnd', attempt: 1 },
  ])

  expect(events.filter((event) => event._tag === 'ToolCallFinished')).toMatchObject([
    { toolCallId: 'proposal', outcome: { _tag: 'Failed' } },
  ])

  expect(events.filter((event) => event._tag === 'QuestionAsked')).toEqual([])

  expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
    toolCallId: 'proposal',
    outcome: { _tag: 'Failed' },
  })
})

test('parks only the server proposal and refuses another opening or ask until the user replies', async () => {
  const provider = scriptedProvider([
    () => Stream.make(open('first'), open('second'), ask(), responseEnded('ToolUse')),
    () => Stream.make(open('retry'), responseEnded('ToolUse')),
    stop,
  ])

  const calls: Array<string> = []

  const service = coordinating({
    allowed: () => Effect.succeed('Room'),
    execute: () => Effect.die('Unexpected ordinary call'),
    openTeam: ({ toolCallId }) => {
      calls.push(toolCallId)

      return toolCallId === 'retry'
        ? Effect.succeed({ _tag: 'Opened', receipt })
        : Effect.succeed({ _tag: 'Confirm', question, proposal })
    },
  })

  const respond = Effect.gen(function* () {
    const loop = yield* AgentLoop

    yield* loop.submit(thread, 'Plan the fix.', 'Interrupt', proposal.inputId)

    const parked = yield* runAndRead

    const pending = yield* Effect.fromNullishOr(projectPendingQuestion(parked))

    expect(pending).toMatchObject({
      toolCallId: 'first',
      questions: [question],
      team: proposal,
    })

    expect(parked.filter((event) => event._tag === 'ToolCallFinished')).toMatchObject([
      { toolCallId: 'second', outcome: { _tag: 'Failed' } },
      { toolCallId: 'ordinary', outcome: { _tag: 'Failed' } },
    ])

    expect(yield* runAndRead).toEqual(parked)

    yield* loop.submit(
      thread,
      'Share the plan with this group?\nChosen: "Use this group"',
      'Interrupt',
      InputId.make('answer'),
      [],
      undefined,
      {
        toolCallId: teamQuestionId(thread, pending.sequence),
        reply: { _tag: 'Answered', answers: [{ choices: ['Use this group'] }] },
      },
    )

    yield* loop.run(thread)
  })

  await roomScenario((sql, store) =>
    sql`INSERT INTO threads (id, cwd) VALUES (${thread}, '/project')`.pipe(
      Effect.andThen(respond),
      Effect.provide(
        loopLayer(provider.layer, [], Layer.succeed(ThreadStore, store)).pipe(
          Layer.provide(service),
        ),
      ),
    ),
  )

  expect(calls).toEqual(['first', 'retry'])

  expect(provider.requestAt(2).messages.at(-1)).toMatchObject({
    toolCallId: 'retry',
    outcome: { _tag: 'Completed', content: '{"objective":"import","revision":1}' },
  })
})

const attempts = () =>
  Stream.make(toolCall('board'), toolCall('plan_board', 'plan', plan), responseEnded('ToolUse'))

const capture = (calls: Array<string>, allowed: ThreadCoordination['Service']['allowed']) =>
  ThreadCoordination.of({
    allowed,
    openTeam: ({ toolCallId }) => {
      calls.push(toolCallId)

      return Effect.succeed({ _tag: 'Opened', receipt })
    },
    execute: (_, name) => {
      calls.push(name)

      return Effect.succeed('{}')
    },
  })

test('an ordinary ask prevents a sibling opening from writing even when no Room is required', async () => {
  const calls: Array<string> = []
  const service = coordinating(capture(calls, () => Effect.succeed('Requests')))

  const provider = scriptedProvider([
    () => Stream.make(ask(), open('sibling'), responseEnded('ToolUse')),
  ])

  const events = await runWithDelegation(provider, service, submitAndRead('Plan it.'))

  expect(provider.requestAt(0).tools.map(({ name }) => name)).toContain('open_team')
  expect(projectPendingQuestion(events)).toMatchObject({ toolCallId: 'ordinary' })
  expect(calls).toEqual([])
})

test.each([
  { before: false, after: 'Board', expected: [] },
  { before: 'Board', after: false, expected: [] },
  { before: 'Board', after: 'Room', expected: ['open'] },
  { before: 'Room', after: 'Board', expected: ['open'] },
] as const)(
  'requires both advertised and current access ($before to $after)',
  async ({ before, after, expected }) => {
    const calls: Array<string> = []
    let access: typeof before = before
    const service = coordinating(capture(calls, () => Effect.succeed(access)))

    for (const issue of [attempts, opening]) {
      access = before

      const provider = scriptedProvider([
        () => {
          access = after

          return issue()
        },
        stop,
      ])

      await runWithDelegation(provider, service, submitAndRead('Plan it.'))
    }

    expect(calls).toEqual([...expected])
  },
)

test('a run that loses coordination scope cannot use its earlier team catalog', async () => {
  const calls: Array<string> = []
  const selected = Deferred.makeUnsafe<RunId>()
  const resume = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    ({ runId }) =>
      Stream.fromEffectDrain(
        Deferred.succeed(selected, runId).pipe(Effect.andThen(Deferred.await(resume))),
      ).pipe(Stream.concat(attempts())),
    stop,
  ])

  const service = coordinating(capture(calls, () => Effect.succeed('Board')))

  await runWithDelegation(
    provider,
    service,
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const running = yield* Effect.forkChild(submitAndRead('Plan it.'))

      const runId = yield* Deferred.await(selected)

      const inputId = InputId.make('untrusted')

      yield* store.appendBatch(thread, [
        {
          _tag: 'InputQueued',
          inputId,
          text: 'Background report',
          delivery: 'FollowUp',
          attachments: [],
          mentions: [],
          continuation: true,
          background: [],
        },
        { _tag: 'InputAccepted', inputId, runId },
      ])

      yield* signal(resume)

      yield* Fiber.join(running)
    }),
  )

  expect(provider.requestAt(0).tools.map(({ name }) => name)).toContain('open_team')
  expect(calls).toEqual([])
})

test('workers and side chats cannot use team capabilities even with a privileged service', async () => {
  const calls: Array<string> = []
  const service = capture(calls, () => Effect.succeed('Board'))
  const worker = scriptedProvider([opening, attempts, stop])
  const side = scriptedProvider([opening, attempts, stop])

  await runWithDelegation(
    worker,
    Layer.succeed(ThreadCoordination, service),
    submitAndRead('Plan it.'),
  )

  await submitAndRead('Plan it.').pipe(
    Effect.provide(
      agentLoopLayer({
        provider: side.layer,
        settings: {
          model: 'stub',
          thinking: 'low',
          speed: 'fast',
          systemPrompt: '',
          sideChat: 'Edits',
        },
      }),
    ),
    Effect.provide(coordinating(service)),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(worker.requestAt(0).tools.map(({ name }) => name)).not.toContain('open_team')
  expect(side.requestAt(0).tools.map(({ name }) => name)).toContain('open_team')
  expect(calls).toEqual([])
})

test('rejects forged approvals, objective selectors, non-planning actions and nested team tools', async () => {
  const calls: Array<string> = []

  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('open_team', 'forged', { ...goal, approved: true }),
        responseEnded('ToolUse'),
      ),
    () =>
      Stream.make(
        toolCall('ask', 'fake', { questions: [{ question: 'Allow?' }], team: proposal }),
        toolCall('board', 'selector', { objective: 'foreign' }),
        toolCall('board', 'array', []),
        toolCall('plan_board', 'claim', { revision: 1, action: { _tag: 'Claim' } }),
        toolCall('plan_board', 'extra', { ...plan, action: { ...plan.action, owner: 'peer' } }),
        exec('cell', 'text([typeof tools.open_team, typeof tools.board, typeof tools.plan_board])'),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  const reserved = ['open_team', 'board', 'plan_board'].map((name) =>
    testTool(name, { lockMode: 'none', run: () => Effect.succeed('shadow') }),
  )

  const events = await runWithDelegation(
    provider,
    coordinating(capture(calls, () => Effect.succeed('Board'))),
    submitAndRead('Plan it.'),
    reserved,
  )

  expect(calls).toEqual([])
  expect(projectPendingQuestion(events)).toBeUndefined()

  expect(provider.requestAt(2).messages.at(-1)).toMatchObject({
    toolCallId: 'cell',
    outcome: {
      _tag: 'Completed',
      content: 'Script completed.\n["undefined","undefined","undefined"]',
    },
  })
})

test('a Notices run can plan before a sibling read and retains Room access without opening teams', async () => {
  const calls: Array<string> = []

  const provider = scriptedProvider([
    () =>
      Stream.make(
        open('forged'),
        exec('members', 'await tools.room({action:"members"})'),
        toolCall('plan_board', 'create', plan),
        toolCall('board'),
        toolCall('post_room', 'post', { text: 'Plan ready' }),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  const program = Effect.gen(function* () {
    const loop = yield* AgentLoop
    const request = InputId.make('invitation')

    yield* loop.submit(thread, 'Plan it.', 'FollowUp', request, [], undefined, undefined, [], {
      kind: 'Request',
      request,
      thread: ThreadId.make('peer'),
    })

    return yield* runAndRead
  })

  const events = await runWithDelegation(
    provider,
    coordinating(capture(calls, () => Effect.succeed('Board'))),
    program,
  )

  const names = provider.requestAt(0).tools.map(({ name }) => name)

  expect(names).not.toContain('open_team')
  expect(names).toEqual(expect.arrayContaining(['board', 'plan_board', 'post_room']))
  expect(calls).toEqual(['room', 'plan_board', 'board', 'post_room'])

  expect(
    events.flatMap((event) => {
      if (event._tag === 'ToolCallFinished' && event.toolCallId === 'create') {
        return [event.outcome._tag]
      }

      return event._tag === 'ItemCompleted' &&
        event.item._tag === 'ToolCall' &&
        event.item.name === 'board'
        ? ['read']
        : []
    }),
  ).toEqual(['Completed', 'read'])
})
