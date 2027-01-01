import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import type { Schema } from 'effect'

import {
  exec,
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
import { TaskDelegation } from './task-delegation.ts'
import { ThreadCoordination } from './thread-coordination.ts'
import { ThreadStore } from './thread-store.ts'

const invitation = { member: ThreadId.make('peer'), revision: 4 }
const saved = JSON.stringify({ status: 'saved', request: 'invitation-1' })

const invite = (id: string, args: Schema.Json = invitation) => toolCall('invite_peer', id, args)

type Call = { readonly name: string; readonly args: Schema.Json }

const coordinating = (
  calls: Array<Call>,
  allowed: ThreadCoordination['Service']['allowed'] = () => Effect.succeed('Board'),
) =>
  Layer.merge(
    TaskDelegation.layer(),
    Layer.succeed(ThreadCoordination, {
      allowed,
      execute: (_, name, args) => {
        calls.push({ name, args })

        return Effect.succeed(name === 'invite_peer' ? saved : '{}')
      },
    }),
  )

const outcome = (events: ReadonlyArray<ThreadEvent>, id: string) =>
  events
    .filter((event) => event._tag === 'ToolCallFinished')
    .find(({ toolCallId }) => toolCallId === id)?.outcome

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

  expect(provider.requestAt(0).tools.map(({ name }) => name)).toContain('invite_peer')

  expect(calls).toEqual([
    { name: 'invite_peer', args: { member: 'peer', revision: 4 } },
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

test('a Notices run can read the Board but cannot invite a peer', async () => {
  const calls: Array<Call> = []

  const provider = scriptedProvider([
    () => Stream.make(invite('notice-invite'), toolCall('board'), responseEnded('ToolUse')),
    stop,
  ])

  const events = await runWithDelegation(
    provider,
    coordinating(calls),
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const request = InputId.make('incoming')

      yield* loop.submit(thread, 'Plan it.', 'FollowUp', request, [], undefined, undefined, [], {
        kind: 'Request',
        request,
        thread: ThreadId.make('peer'),
      })

      return yield* runAndRead
    }),
  )

  const names = provider.requestAt(0).tools.map(({ name }) => name)

  expect(names).toContain('board')
  expect(names).not.toContain('invite_peer')
  expect(outcome(events, 'notice-invite')).toMatchObject({ _tag: 'Failed' })
  expect(calls).toEqual([{ name: 'board', args: {} }])
})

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
          origin: { kind: 'Request', request: inputId, thread: invitation.member },
        },
        { _tag: 'InputAccepted', inputId, runId },
      ])

      yield* signal(resume)

      return yield* Fiber.join(running)
    }),
  )

  expect(provider.requestAt(0).tools.map(({ name }) => name)).toContain('invite_peer')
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

    const provider = scriptedProvider([
      () => {
        access = after

        return Stream.make(invite('forged'), responseEnded('ToolUse'))
      },
      stop,
    ])

    const events = await runWithDelegation(
      provider,
      coordinating(calls, () => Effect.succeed(access)),
      submitAndRead('Invite the peer.'),
    )

    expect(provider.requestAt(0).tools.some(({ name }) => name === 'invite_peer')).toBe(advertised)
    expect(outcome(events, 'forged')).toMatchObject({ _tag: 'Failed' })
    expect(calls).toEqual([])
  },
)

test('rejects forged invitation fields and reserves the name against nested tools', async () => {
  const calls: Array<Call> = []

  const provider = scriptedProvider([
    () =>
      Stream.make(
        invite('selector', { ...invitation, objective: 'another-objective' }),
        invite('override', { ...invitation, notify: true }),
        exec('cell', 'text(typeof tools.invite_peer)'),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  const events = await runWithDelegation(
    provider,
    coordinating(calls),
    submitAndRead('Invite the peer.'),
    [testTool('invite_peer', { lockMode: 'none', run: () => Effect.die('Unexpected shadow') })],
  )

  expect(calls).toEqual([])
  expect(outcome(events, 'selector')).toMatchObject({ _tag: 'Failed' })
  expect(outcome(events, 'override')).toMatchObject({ _tag: 'Failed' })

  expect(outcome(events, 'cell')).toMatchObject({
    _tag: 'Completed',
    content: 'Script completed.\nundefined',
  })
})
