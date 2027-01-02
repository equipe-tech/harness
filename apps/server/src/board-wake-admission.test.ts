import { expect, test } from 'bun:test'

import { ObjectiveId } from '@harness/contracts/board'
import { CellId, InputId, ResponseId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Stream } from 'effect'

import { scriptedProvider, stop } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { sequenced } from '../../../packages/agent-loop/src/thread-events.test-utils.ts'
import { accepted, deliveryFixture, queued } from './agent-delivery.fixture.ts'
import { waitingForAgent } from './agent-delivery.ts'
import { dispatched, reviewer } from './board-dispatch.fixture.ts'
import { charged, parkReady, readyPeer } from './board-wake-dispatch.fixture.ts'
import { makeInterruptedRuns } from './interrupted-runs.ts'
import {
  appendEvents,
  reply,
  run,
  startedInput,
  tagged,
  threadProject,
} from './scenario.test-utils.ts'
import { planningServer } from './team-board.fixture.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { completed, runsEnded } from './thread-requests.fixture.ts'

const { runId } = accepted
const toolCallId = ToolCallId.make('listen')
const responseId = ResponseId.make('waiting')
const condition = { until: 'Ready' } as const
const wake = { board: runId, toolCallId }
const consumed = { ...wake, phase: 'Consumed' } as const
const user = startedInput(InputId.make('plan'), runId)

const parked = [
  {
    _tag: 'ItemCompleted',
    runId,
    responseId,
    item: { _tag: 'ToolCall', name: 'wait_board', toolCallId, arguments: condition },
  },
  { _tag: 'ToolCallStarted', runId, toolCallId, boardWait: condition },
  {
    _tag: 'ResponseEnded',
    runId,
    responseId,
    decision: 'Continue',
    model: 'stub',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 0,
  },
] as const

const receipt = {
  _tag: 'ToolCallFinished',
  runId,
  toolCallId,
  outcome: { _tag: 'Completed', content: 'Ready.' },
} as const

test('startup leaves a consumed user Board wake to the dispatcher and a private DM joins its run', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id, database } = fixture

      yield* appendEvents(database, id, [...user, ...parked, receipt])

      const runs = yield* makeInterruptedRuns(database, () => false)
      const server = yield* planningServer(fixture, [reply('Private reply.')], false)

      yield* runs.resume(server.execution)

      yield* server.execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

      expect(server.provider.requests).toHaveLength(0)

      yield* server.execution.submit({ id, inputId: InputId.make('dm'), text: 'Change plans.' })

      yield* runsEnded(server, id, 1)

      expect(server.provider.requestAt(0).runId).toBe(runId)

      expect(server.provider.requestAt(0).messages.at(-1)).toMatchObject({
        _tag: 'UserMessage',
        text: 'Change plans.',
      })
    }),
  ))

test('a restart answers the DM that was saved before a coordination disable revoked the paid wait', () =>
  run(
    Effect.gen(function* () {
      const { source, target, store, identity, database, directory, allow } = yield* charged
      const inputId = InputId.make('dm')

      yield* store.append(source, ended(identity.runId))

      yield* store.append(target, {
        _tag: 'InputQueued',
        inputId,
        text: 'Change plans.',
        delivery: 'Interrupt',
        attachments: [],
        mentions: [],
      })

      yield* allow(false)

      const runs = yield* makeInterruptedRuns(database, () => false)

      const server = yield* planningServer({ id: target, database, directory }, [
        reply('Private reply.'),
      ])

      yield* runs.resume(server.execution)

      const history = yield* runsEnded(server, target, 1)

      expect(
        tagged(history, 'InputAccepted').filter((event) => event.inputId === inputId),
      ).toHaveLength(1)

      expect(server.provider.requests).toHaveLength(1)

      expect(server.provider.requestAt(0).messages.at(-1)).toMatchObject({
        _tag: 'UserMessage',
        text: 'Change plans.',
      })
    }),
  ))

const waitingPeer = Effect.gen(function* () {
  const room = yield* dispatched
  const identity = { threadId: room.target, runId: reviewer, toolCallId }

  yield* room.store.appendBatch(room.target, [room.receipt, room.accepted])

  yield* room.asTarget(parkReady(room, identity))

  return room
})

test.each([
  { stage: 'no signal', room: waitingPeer, notice: 'interrupted', ended: false },
  { stage: 'already ended for it', room: waitingPeer, notice: 'interrupted', ended: true },
  { stage: 'a pending signal', room: readyPeer, notice: 'interrupted', ended: false },
  { stage: 'a consumed signal', room: charged, notice: '"cause":"Ready"', ended: false },
])(
  'a restart answers once the DM that an invited peer received while its wait had $stage',
  ({ room, notice, ended: closed }) =>
    run(
      Effect.gen(function* () {
        const { source, target, store, identity, database, directory } = yield* room
        const inputId = InputId.make('dm')

        yield* store.append(source, ended(identity.runId))

        yield* store.append(target, {
          _tag: 'InputQueued',
          inputId,
          text: 'Change plans.',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        })

        if (closed) {
          yield* store.append(target, {
            _tag: 'ToolCallFinished',
            runId: reviewer,
            toolCallId,
            outcome: { _tag: 'Completed', content: '{"interrupted":"By the user."}' },
          })
        }

        const runs = yield* makeInterruptedRuns(database, () => false)

        const server = yield* planningServer({ id: target, database, directory }, [
          reply('Private reply.'),
        ])

        yield* runs.resume(server.execution)

        const history = yield* runsEnded(server, target, 1)

        expect(
          tagged(history, 'InputAccepted').filter((event) => event.inputId === inputId),
        ).toMatchObject([{ runId: reviewer }])

        expect(server.provider.requests).toHaveLength(1)
        expect(completed(server.provider.requestAt(0), 'listen')).toContain(notice)

        expect(server.provider.requestAt(0).messages.at(-1)).toMatchObject({
          _tag: 'UserMessage',
          text: 'Change plans.',
        })
      }),
    ),
)

test('a saved message continues its run even while the recovery of the invitation holds the agent', () =>
  run(
    Effect.gen(function* () {
      const { target, store, database } = yield* waitingPeer
      const continued: Array<[ThreadId, 'Message' | undefined]> = []

      yield* store.appendBatch(target, [
        {
          _tag: 'InputQueued',
          inputId: InputId.make('dm'),
          text: 'Change plans.',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        },
        {
          _tag: 'ToolCallFinished',
          runId: reviewer,
          toolCallId,
          outcome: { _tag: 'Completed', content: '{"interrupted":"By the user."}' },
        },
      ])

      const runs = yield* makeInterruptedRuns(database, () => false)

      yield* runs.resume({
        agentBusy: () => true,
        continueRun: (id, awaits) => Effect.sync(() => continued.push([id, awaits])),
      })

      expect(continued).toEqual([[target, 'Message']])
    }),
  ))

test('accepted invitation recovery cannot replay an unread Board wake', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([stop])

      const { append, recover, released } = yield* deliveryFixture(provider, {
        allowed: () => Effect.succeed('Board'),
        canResumeInvitation: () => Effect.succeed(true),
        execute: () => Effect.die('Unexpected call'),
      })

      const origin = { ...queued.origin, invitation: ObjectiveId.make('objective') }
      let authorizationCalls = 0

      yield* append([{ ...queued, origin }, accepted, ...parked, receipt])

      yield* recover(
        Effect.sync(() => {
          authorizationCalls += 1
        }),
      )

      yield* released

      expect(authorizationCalls).toBe(0)
      expect(provider.requests).toHaveLength(0)
    }),
  ))

test('consumed dispatch requires an unread top-level receipt for the marked Board call', () => {
  const events = [...user, ...parked]
  const nested = { cellId: CellId.make('cell'), line: 1 }

  expect(waitingForAgent(sequenced([...events, receipt]), consumed)).toBe(true)
  expect(waitingForAgent(sequenced([...user, receipt]), consumed)).toBe(false)
  expect(waitingForAgent(sequenced([...events, { ...receipt, nested }]), consumed)).toBe(false)

  expect(
    waitingForAgent(
      sequenced([
        ...events,
        receipt,
        {
          _tag: 'ResponseRetryScheduled',
          runId,
          responseId,
          reason: 'TransportFailed',
          attempt: 1,
          retryAt: 10,
        },
      ]),
      consumed,
    ),
  ).toBe(false)
})

test('Continue succeeds after a failed Board wake once the checkout is available again', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([stop])
      const { id, fs, cwd, execution, append, events, released } = yield* deliveryFixture(provider)

      yield* append([...user, ...parked])

      yield* fs.rename(cwd, cwd + '-moved')

      expect((yield* Effect.flip(execution.resumeAgent(id, wake))).reason).toBe(
        'WorkingDirectoryMissing',
      )

      yield* released

      yield* fs.rename(cwd + '-moved', cwd)

      yield* execution.submit({
        id,
        inputId: InputId.make('continue'),
        text: '',
        continuation: true,
      })

      yield* released

      const history = yield* events

      expect(tagged(history, 'ToolCallFinished')).toMatchObject([
        { runId, toolCallId, outcome: { _tag: 'Cancelled' } },
      ])

      expect(tagged(history, 'RunPaused')).toMatchObject([{ runId, reason: 'InvalidRequest' }])
      expect(history.at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
      expect(provider.requestAt(0).runId).toBe(runId)
    }),
  ))

test('a consumed Full wake rechecks collaboration after the dispatcher schedules it', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([stop])

      const { id, execution, append, released } = yield* deliveryFixture(provider, {
        allowed: () => Effect.succeed(false),
        execute: () => Effect.die('No shared access.'),
        confirmBoardWake: () => Effect.succeed(false),
        resumeBoard: () => Effect.die('A consumed signal must not be charged again.'),
      })

      yield* append([...user, ...parked, receipt])

      yield* execution.resumeAgent(id, consumed)

      yield* released

      expect(provider.requests).toHaveLength(0)
    }),
  ))
