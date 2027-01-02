import { expect, test } from 'bun:test'

import { ObjectiveId } from '@harness/contracts/board'
import { InputId, RoomId, ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import type { Schema } from 'effect'

import {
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
import { expansion, peerQuestion } from './peer-proposal.fixture.ts'
import { roomScenario } from './room-posts.fixture.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadCoordination } from './thread-coordination.ts'
import { outcome } from './thread-events.test-utils.ts'
import { projectPendingQuestion, teamQuestionId } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import { ToolFailure } from './tool-registry.ts'

const peer = ThreadId.make('peer')
const invitation = { members: [peer] }
const saved = JSON.stringify({ status: 'saved', request: 'invitation-1' })

const invite = (id: string, args: Schema.Json = invitation) => toolCall('invite_peers', id, args)

const batch = expansion.command

const peers = (id: string, args: Schema.Json = batch) => toolCall('start_peers', id, args)

const work = (id: string, action: Schema.Json) => toolCall('work_board', id, { action })

type Call = { readonly name: string; readonly args: Schema.Json }

const coordinating = (
  calls: Array<Call>,
  allowed: ThreadCoordination['Service']['allowed'] = () => Effect.succeed('Board'),
) =>
  Layer.merge(
    TaskDelegation.layer(),
    Layer.succeed(ThreadCoordination, {
      allowed,
      startPeers: (_, command) => {
        calls.push({ name: 'start_peers', args: command })

        return Effect.succeed({ _tag: 'Saved', content: saved })
      },
      invitePeers: (_, command) => {
        calls.push({ name: 'invite_peers', args: command })

        return Effect.succeed({ _tag: 'Saved', content: saved })
      },
      execute: (_, name, args) => {
        calls.push({ name, args })

        return Effect.succeed('{}')
      },
    }),
  )

test('a Full run with Board access saves an invitation before processing the next Board call', async () => {
  const calls: Array<Call> = []

  const provider = scriptedProvider([
    () => Stream.make(invite('invite'), toolCall('board'), responseEnded('ToolUse')),
    stop,
  ])

  const events = await runWithDelegation(
    provider,
    coordinating(calls),
    submitAndRead('Invite the peer to this objective.'),
  )

  expect(provider.requestAt(0).tools.map(({ name }) => name)).toContain('invite_peers')

  expect(calls).toEqual([
    { name: 'invite_peers', args: { members: ['peer'] } },
    { name: 'board', args: {} },
  ])

  expect(outcome(events, 'invite')).toEqual({ _tag: 'Completed', content: saved })

  const finished = events.findIndex(
    (event) => event._tag === 'ToolCallFinished' && event.toolCallId === 'invite',
  )

  const read = events.findIndex(
    (event) =>
      event._tag === 'ItemCompleted' &&
      event.item._tag === 'ToolCall' &&
      event.item.toolCallId === 'board',
  )

  expect(finished).toBeLessThan(read)
})

test.each([
  {
    name: 'an invitation',
    does: 'can claim the next Board task',
    origin: { invitation: ObjectiveId.make('review') },
    tools: ['board', 'work_board'],
    expected: [
      { name: 'board', args: {} },
      { name: 'work_board', args: { action: { _tag: 'Claim' } } },
    ],
  },
  {
    name: 'an ordinary request',
    does: 'cannot reach the Board',
    origin: {},
    tools: [],
    expected: [],
  },
])(
  'a run from $name $does and never invites or starts peers',
  async ({ origin, tools, expected }) => {
    const calls: Array<Call> = []

    const provider = scriptedProvider([
      () => Stream.make(peers('chain'), responseEnded('ToolUse')),
      () =>
        Stream.make(
          invite('notice-invite'),
          toolCall('board'),
          work('next', { _tag: 'Claim' }),
          responseEnded('ToolUse'),
        ),
      stop,
    ])

    const events = await runWithDelegation(
      provider,
      coordinating(calls),
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore
        const request = InputId.make('incoming')

        yield* loop.submit(thread, 'Plan it.', 'FollowUp', request, [], undefined, undefined, [], {
          kind: 'Request',
          request,
          thread: ThreadId.make('peer'),
          ...origin,
        })

        yield* loop.run(thread, { agent: [request] })

        return yield* store.read(thread)
      }),
    )

    const names = provider.requestAt(0).tools.map(({ name }) => name)

    expect(
      names.filter((name) => ['board', 'work_board', 'invite_peers', 'start_peers'].includes(name)),
    ).toEqual([...tools])

    expect(outcome(events, 'chain')).toMatchObject({ _tag: 'Failed' })
    expect(outcome(events, 'notice-invite')).toMatchObject({ _tag: 'Failed' })

    expect(calls).toEqual([...expected])
  },
)

test('an advertised invitation fails if the streaming run falls to Notices', async () => {
  const calls: Array<Call> = []
  const selected = Deferred.makeUnsafe<RunId>()
  const resume = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    ({ runId }) =>
      Stream.fromEffectDrain(
        Deferred.succeed(selected, runId).pipe(Effect.andThen(Deferred.await(resume))),
      ).pipe(Stream.concat(Stream.make(invite('stale'), responseEnded('ToolUse')))),
    stop,
  ])

  const events = await runWithDelegation(
    provider,
    coordinating(calls),
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const running = yield* Effect.forkChild(submitAndRead('Invite the peer.'))

      const runId = yield* Deferred.await(selected)

      const inputId = InputId.make('late-request')

      yield* store.appendBatch(thread, [
        {
          _tag: 'InputQueued',
          inputId,
          text: 'Peer work',
          delivery: 'FollowUp',
          attachments: [],
          mentions: [],
          origin: { kind: 'Request', request: inputId, thread: peer },
        },
        { _tag: 'InputAccepted', inputId, runId },
      ])

      yield* signal(resume)

      return yield* Fiber.join(running)
    }),
  )

  expect(provider.requestAt(0).tools.map(({ name }) => name)).toContain('invite_peers')
  expect(outcome(events, 'stale')).toMatchObject({ _tag: 'Failed' })
  expect(calls).toEqual([])
})

test.each([
  { before: 'Room', after: 'Board', advertised: false },
  { before: 'Board', after: 'Room', advertised: true },
] as const)(
  'requires both advertised and current Board access ($before to $after)',
  async ({ before, after, advertised }) => {
    const calls: Array<Call> = []
    let access: typeof before = before

    for (const call of [invite('forged'), work('claim', { _tag: 'Claim' }), peers('start')]) {
      access = before

      const provider = scriptedProvider([
        () => {
          access = after

          return Stream.make(call, responseEnded('ToolUse'))
        },
        stop,
      ])

      const events = await runWithDelegation(
        provider,
        coordinating(calls, () => Effect.succeed(access)),
        submitAndRead('Invite the peer.'),
      )

      const names = new Set(provider.requestAt(0).tools.map(({ name }) => name))

      expect(names.has('invite_peers')).toBe(advertised)
      expect(names.has('work_board')).toBe(advertised)
      expect(names.has('start_peers')).toBe(advertised)

      expect(events.filter((event) => event._tag === 'ToolCallFinished')).toMatchObject([
        { outcome: { _tag: 'Failed' } },
      ])
    }

    expect(calls).toEqual([])
  },
)

test('rejects forged invitation fields, invalid work and nested Board tools', async () => {
  const calls: Array<Call> = []

  const provider = scriptedProvider([
    () =>
      Stream.make(
        invite('selector', { ...invitation, objective: 'another-objective' }),
        invite('override', { ...invitation, notify: true }),
        work('cancel', { _tag: 'Cancel', task: 'fix', version: 1, reason: 'unneeded' }),
        work('missing-attempt', { _tag: 'Release', task: 'fix' }),
        work('missing-evidence', { _tag: 'Complete', task: 'fix', attempt: 'one', result: 'Done' }),
        work('forged-owner', { _tag: 'Claim', member: 'other' }),
        exec(
          'cell',
          'text([typeof tools.invite_peers, typeof tools.start_peers, typeof tools.work_board])',
        ),
        responseEnded('ToolUse'),
      ),
    () => Stream.make(peers('approve', { ...batch, approved: true }), responseEnded('ToolUse')),
    () =>
      Stream.make(
        peers('target', { peers: [{ ...batch.peers[0], target: 'someone' }] }),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  const events = await runWithDelegation(
    provider,
    coordinating(calls),
    submitAndRead('Invite the peer.'),
    ['invite_peers', 'start_peers', 'work_board'].map((name) =>
      testTool(name, { lockMode: 'none', run: () => Effect.die('Unexpected shadow') }),
    ),
  )

  expect(calls).toEqual([])

  for (const id of [
    'selector',
    'override',
    'cancel',
    'missing-attempt',
    'missing-evidence',
    'forged-owner',
    'approve',
    'target',
  ]) {
    expect(outcome(events, id)).toMatchObject({ _tag: 'Failed' })
  }

  expect(outcome(events, 'cell')).toMatchObject({
    _tag: 'Completed',
    content: 'Script completed.\n["undefined","undefined","undefined"]',
  })
})

test('Full Board work forwards task and attempt evidence and never reports a refused settlement as complete', async () => {
  const calls: Array<Call> = []
  const receipt = '{"objective":"imports","revision":5,"task":"parse","attempt":"one"}'

  const service = Layer.succeed(ThreadCoordination, {
    allowed: () => Effect.succeed('Board'),
    execute: ({ toolCallId }, name, args) => {
      calls.push({ name, args })

      return toolCallId === 'claim'
        ? Effect.succeed(receipt)
        : Effect.fail(new ToolFailure({ message: 'Outstanding work' }))
    },
  })

  const finish = {
    action: {
      _tag: 'Complete',
      task: 'parse',
      attempt: 'one',
      result: 'Fixed',
      evidence: 'Imports pass',
    },
  }

  const provider = scriptedProvider([
    () => Stream.make(peers('unsupported'), responseEnded('ToolUse')),
    () => Stream.make(work('claim', { _tag: 'Claim', task: 'parse' }), responseEnded('ToolUse')),
    () => Stream.make(toolCall('work_board', 'complete', finish), responseEnded('ToolUse')),
    stop,
  ])

  const events = await runWithDelegation(
    provider,
    Layer.merge(TaskDelegation.layer(), service),
    submitAndRead('Fix the parser.'),
  )

  expect(provider.requestAt(0).tools.map(({ name }) => name)).not.toContain('start_peers')
  expect(outcome(events, 'unsupported')).toMatchObject({ _tag: 'Failed' })
  expect(outcome(events, 'claim')).toEqual({ _tag: 'Completed', content: receipt })
  expect(outcome(events, 'complete')).toEqual({ _tag: 'Failed', message: 'Outstanding work' })

  expect(calls).toEqual([
    { name: 'work_board', args: { action: { _tag: 'Claim', task: 'parse' } } },
    { name: 'work_board', args: finish },
  ])
})

test('the server peer question parks alone and the approved retry returns only its saved receipt', async () => {
  const calls: Array<Call> = []

  const proposal = {
    _tag: 'Peers',
    limit: 8,
    audience: {
      room: RoomId.make('room'),
      project: '/project',
      group: 'group',
      members: [thread],
    },
  } as const

  const service = ThreadCoordination.of({
    allowed: () => Effect.succeed('Board'),
    execute: (_, name, args) => {
      calls.push({ name, args })

      return Effect.succeed('{}')
    },
    startPeers: ({ toolCallId }, command) => {
      calls.push({ name: toolCallId, args: command })

      if (toolCallId === 'retry') {
        return Effect.succeed({ _tag: 'Saved', content: saved })
      }

      return Effect.succeed({
        _tag: 'Confirm',
        question: peerQuestion,
        proposal,
      })
    },
  })

  const provider = scriptedProvider([
    () => Stream.make(toolCall('board'), peers('sibling'), responseEnded('ToolUse')),
    () =>
      Stream.make(
        peers('propose'),
        toolCall('post_room', 'post', { text: 'Go' }),
        responseEnded('ToolUse'),
      ),
    () => Stream.make(peers('retry'), responseEnded('ToolUse')),
    stop,
  ])

  const respond = Effect.gen(function* () {
    const loop = yield* AgentLoop

    yield* loop.submit(thread, 'Start a reviewer.', 'Interrupt', InputId.make('plan'))

    const parked = yield* runAndRead
    const pending = yield* Effect.fromNullishOr(projectPendingQuestion(parked))

    expect(pending).toMatchObject({
      toolCallId: 'propose',
      questions: [peerQuestion],
      team: proposal,
    })

    expect(outcome(parked, 'sibling')).toMatchObject({ _tag: 'Failed' })
    expect(outcome(parked, 'post')).toMatchObject({ _tag: 'Failed' })
    expect(outcome(parked, 'propose')).toBeUndefined()

    yield* loop.submit(
      thread,
      'Start a reviewer?\nChosen: "Start these peers"',
      'Interrupt',
      InputId.make('approved'),
      [],
      undefined,
      {
        toolCallId: teamQuestionId(thread, pending.sequence),
        reply: { _tag: 'Answered', answers: [{ choices: ['Start these peers'] }] },
      },
    )

    yield* loop.run(thread)
  })

  await roomScenario((sql, store) =>
    sql`INSERT INTO threads (id, cwd) VALUES (${thread}, '/project')`.pipe(
      Effect.andThen(respond),
      Effect.provide(
        loopLayer(provider.layer, [], Layer.succeed(ThreadStore, store)).pipe(
          Layer.provide([TaskDelegation.layer(), Layer.succeed(ThreadCoordination, service)]),
        ),
      ),
    ),
  )

  expect(calls).toEqual([
    { name: 'board', args: {} },
    { name: 'propose', args: batch },
    { name: 'retry', args: batch },
  ])

  expect(provider.requestAt(3).messages.at(-1)).toMatchObject({
    toolCallId: 'retry',
    outcome: { _tag: 'Completed', content: saved },
  })
})
