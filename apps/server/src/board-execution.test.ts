import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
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

const scenario = Effect.gen(function* () {
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(':memory:')), ThreadStore)
  const authority = yield* makeThreadAuthority
  const execute = makeBoardExecution(store, authority)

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
        outstanding: false,
        operation: jsonDigest(['member', 'requested', 'write']),
        sequence: 3,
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

test('identifies the accepted request and distinguishes nested operations in the same run', () =>
  run(
    Effect.gen(function* () {
      const { append, live } = yield* scenario

      yield* append([queued, accepted])

      const cellId = CellId.make('script')

      expect(yield* live({ ...identity, nested: { cellId, line: 2 } })).toEqual({
        threadId,
        runId,
        inputId: queued.inputId,
        source: queued.origin.thread,
        kind: 'Invitation',
        outstanding: false,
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
  mayCoordinate: true,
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

const refusals = [
  { name: 'missing admission', events: [queued] },
  {
    name: 'a withdrawn input',
    events: [queued, { _tag: 'InputWithdrawn', inputId: queued.inputId }, accepted],
  },
  { name: 'a room delivery', events: startedInput(InputId.make('room:post'), runId) },
  { name: 'a worker task', events: startedInput(InputId.make('task:call'), runId) },
  { name: 'a plain continuation with Full scope', events: [continuation, continued] },
  {
    name: 'background work with Full scope',
    events: [{ ...continuation, background: [] }, continued],
  },
  { name: 'a user run joined by a continuation', events: [...user, continuation, continued] },
  { name: 'a request with user steering', events: [queued, accepted, ...user] },
  { name: 'an outcome with Full scope', events: [{ ...outcome, mayCoordinate: true }, delivered] },
  {
    name: 'a request joined by an outcome',
    events: [queued, accepted, { ...outcome, mayCoordinate: true }, delivered],
  },
  { name: 'a request with a background report', events: [{ ...queued, background: [] }, accepted] },
  { name: 'a request with Full scope', events: [{ ...queued, mayCoordinate: true }, accepted] },
  {
    name: 'a self request',
    events: [{ ...queued, origin: { ...queued.origin, thread: threadId } }, accepted],
  },
  {
    name: 'a different request ID',
    events: [{ ...queued, origin: { ...queued.origin, request: direct } }, accepted],
  },
  { name: 'a pending question', events: [...user, question] },
  {
    name: 'an answered question',
    events: [
      ...user,
      question,
      {
        _tag: 'QuestionAnswered',
        runId,
        toolCallId,
        inputId: InputId.make('answer'),
        text: 'Answer',
      },
    ],
  },
  {
    name: 'a pause',
    events: [
      queued,
      accepted,
      { _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'Paused' },
    ],
  },
  { name: 'a user stop', events: [...user, userStops(runId)] },
  { name: 'an ended request', events: [queued, accepted, ended(runId)] },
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
