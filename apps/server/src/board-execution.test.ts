import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import { ObjectiveId } from '@harness/contracts/board'
import { CellId, InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'

import { accepted, queued } from './agent-delivery.fixture.ts'
import { makeBoardExecution } from './board-execution.ts'
import { jsonDigest } from './json-digest.ts'
import { run, startedInput } from './scenario.test-utils.ts'
import { ended, queuedOutcome, userStops } from './thread-requests.events.fixture.ts'

const threadId = ThreadId.make('member')
const { runId } = accepted
const toolCallId = ToolCallId.make('write')
const identity = { threadId, runId, toolCallId }
const direct = InputId.make('direct')
const user = startedInput(direct, runId, 'Private instruction')
const denied = { _tag: 'BoardError', reason: 'Denied' }
const objective = ObjectiveId.make('board')
const invited = { ...queued, origin: { ...queued.origin, invitation: objective } }

const scenario = Effect.gen(function* () {
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(':memory:')), ThreadStore)
  const authority = yield* makeThreadAuthority

  const execute = makeBoardExecution(store, {
    running: authority.running,
    commandIds: () => Effect.succeed(undefined),
  })

  return {
    append: (events: ReadonlyArray<ThreadEventData>) => store.appendBatch(threadId, events),
    live: (call: ToolCallIdentity = identity) =>
      authority.withOwnership(threadId, (owner) => owner.trackRun(execute(call))),
    idle: execute(identity),
  }
})

test('binds the direct input to its live run and the last event without disclosing the DM', () =>
  run(
    Effect.gen(function* () {
      const { append, live, idle } = yield* scenario

      yield* append(user)

      expect(yield* Effect.flip(idle)).toMatchObject(denied)

      yield* append([{ _tag: 'ToolCallStarted', runId, toolCallId }])

      expect(yield* live()).toEqual({
        threadId,
        runId,
        inputId: direct,
        source: null,
        kind: 'User',
        messagedAt: expect.any(Number),
        mayCoordinate: true,
        decisions: [],
        operation: jsonDigest(['member', 'requested', 'write']),
        sequence: 3,
        work: expect.any(Function),
      })

      const other = RunId.make('other')

      yield* append([ended(runId), ...startedInput(InputId.make('next'), other)])

      expect(yield* Effect.flip(live())).toMatchObject(denied)

      expect(yield* live({ ...identity, runId: other })).toMatchObject({
        kind: 'User',
        inputId: 'next',
        sequence: 6,
      })
    }),
  ))

test('identifies the accepted invitation and distinguishes nested operations in the same run', () =>
  run(
    Effect.gen(function* () {
      const { append, live } = yield* scenario

      yield* append([invited, accepted])

      const cellId = CellId.make('script')

      const nested = yield* live({ ...identity, nested: { cellId, line: 2 } })

      expect(nested).not.toHaveProperty('messagedAt')

      expect(nested).toMatchObject({
        threadId,
        runId,
        inputId: queued.inputId,
        source: queued.origin.thread,
        kind: 'Invitation',
        invitation: { runId, inputId: queued.inputId, origin: invited.origin },
        mayCoordinate: false,
        operation: jsonDigest(['member', 'requested', 'write', 'script', 2]),
        sequence: 2,
      })
    }),
  ))

const continuation = {
  _tag: 'InputQueued',
  inputId: InputId.make('continue'),
  delivery: 'Interrupt',
  continuation: true,
  attachments: [],
  mentions: [],
  text: '',
} as const

const continued = { ...accepted, inputId: continuation.inputId }
const outcome = queuedOutcome(queued.origin.thread, 'result', 'Private result')
const delivered = { ...accepted, inputId: outcome.inputId }

const question = {
  _tag: 'QuestionAsked',
  runId,
  toolCallId,
  questions: [{ question: 'Where?', field: 'ShortText', options: [] }],
} as const

const answered = {
  _tag: 'QuestionAnswered',
  runId,
  toolCallId,
  inputId: InputId.make('answer'),
  text: 'Answer',
} as const

const entries = [
  {
    name: 'a room mention',
    events: startedInput(InputId.make('room:post'), runId),
    directed: true,
    mayCoordinate: true,
  },
  {
    name: 'background work of a run with the Board',
    events: [{ ...continuation, background: [], mayCoordinate: true }, continued],
    directed: false,
    mayCoordinate: true,
  },
  {
    name: 'an outcome that a run with the Board asked for',
    events: [{ ...outcome, mayCoordinate: true }, delivered],
    directed: false,
    mayCoordinate: true,
  },
  {
    name: 'a user run joined by a continuation',
    events: [...user, continuation, continued],
    directed: true,
    mayCoordinate: true,
  },
  {
    name: 'a user run after an ordinary answer',
    events: [...user, question, answered],
    directed: true,
    mayCoordinate: true,
  },
  {
    name: 'an ordinary request with user steering',
    events: [queued, accepted, ...user],
    directed: true,
    mayCoordinate: false,
  },
] satisfies ReadonlyArray<{
  name: string
  events: ReadonlyArray<ThreadEventData>
  directed: boolean
  mayCoordinate: boolean
}>

test.each(entries)(
  'lets a member use the Board after $name',
  ({ events, directed, mayCoordinate }) =>
    run(
      Effect.gen(function* () {
        const { append, live } = yield* scenario

        yield* append(events)

        const member = yield* live()

        expect(member).toMatchObject({ kind: 'User', source: null, mayCoordinate })
        expect(member.messagedAt !== undefined).toBe(directed)
      }),
    ),
)

const refusals = [
  { name: 'missing admission', events: [invited] },
  { name: 'a worker task', events: startedInput(InputId.make('task:call'), runId) },
  { name: 'a worker message', events: startedInput(InputId.make('message:call'), runId) },
  { name: 'an ordinary request', events: [queued, accepted] },
  {
    name: 'an ordinary request with Full scope',
    events: [{ ...queued, mayCoordinate: true }, accepted],
  },
  {
    name: 'background work of a run without the Board',
    events: [{ ...continuation, background: [] }, continued],
  },
  { name: 'an outcome that a run without the Board asked for', events: [outcome, delivered] },
  {
    name: 'an invitation from the thread itself',
    events: [{ ...invited, origin: { ...invited.origin, thread: threadId } }, accepted],
  },
  { name: 'a pending question', events: [...user, question] },
  { name: 'a user stop', events: [...user, userStops(runId)] },
  { name: 'an ended invitation', events: [invited, accepted, ended(runId)] },
] satisfies ReadonlyArray<{ name: string; events: ReadonlyArray<ThreadEventData> }>

test.each(refusals)('denies board execution after $name even under live ownership', ({ events }) =>
  run(
    Effect.gen(function* () {
      const { append, live } = yield* scenario

      yield* append(events)

      expect(yield* Effect.flip(live())).toMatchObject(denied)
    }),
  ),
)
