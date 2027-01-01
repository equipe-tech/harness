import { expect, test } from 'bun:test'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { initialRunInput, queuedInputs } from '@harness/agent-loop/thread-projections'
import { ObjectiveId } from '@harness/contracts/board'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Stream } from 'effect'
import { Statement } from 'effect/sql'

import {
  exec,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { sequenced } from '../../../packages/agent-loop/src/thread-events.test-utils.ts'
import { queued } from './agent-delivery.fixture.ts'
import { completionBatch } from './completion-batch.ts'
import { continuableWaits } from './continuable-waits.ts'
import {
  appendEvents,
  pollUntil,
  reply,
  run,
  serve,
  startedInput,
  tagged,
} from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { ended, fromPeer, startedTests } from './thread-requests.events.fixture.ts'
import { projectPair } from './thread-requests.fixture.ts'

const privateInput = InputId.make('private')
const privateRun = RunId.make('private-run')
const objective = ObjectiveId.make('goal:review')

const changed = () =>
  Stream.fail(new ProviderError({ reason: 'AccountChanged', message: 'Changed.' }))

const invite = (thread: ThreadId, key: string, invitation = objective) => {
  const inputId = InputId.make('invitation:' + key.repeat(64))

  return {
    ...queued,
    inputId,
    text: 'Check the team objective.',
    origin: { kind: 'Request', thread, request: inputId, invitation },
  } as const
}

const interrupted = Effect.fnUntraced(function* (
  provider: ReturnType<typeof scriptedProvider>,
  alongside: ReadonlyArray<ThreadEventData> = [],
) {
  const { source, target, database, directory } = yield* projectPair
  const receipt = invite(source, 'a')

  yield* appendEvents(database, target, [receipt, ...alongside])

  const execution = yield* serve(database, provider, directory)
  const history = savedEvents(database, target)

  const deliver = (input = receipt) =>
    execution.submitAgent(target, [input], Effect.succeed({ coordination: { source, target } }))

  const settled = (count: number) =>
    pollUntil(
      history,
      (events) => tagged(events, 'RunEnded').length === count && !execution.agentBusy(target),
    )

  yield* execution.submit({ id: target, inputId: privateInput, text: 'Private work.' })

  return { source, receipt, deliver, history, settled }
})

test('a private launch skips the queued invitation until its own delivery retries', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([reply('Private answer.'), reply('Checked.')])
      const { receipt, deliver, settled } = yield* interrupted(provider)
      const events = yield* settled(1)

      expect(tagged(events, 'InputAccepted')).toMatchObject([{ inputId: privateInput }])
      expect(queuedInputs(events)).toMatchObject([receipt])
      expect(JSON.stringify(provider.requestAt(0).messages)).not.toContain(receipt.text)

      yield* deliver()

      expect(tagged(yield* settled(2), 'InputAccepted')).toMatchObject([
        { inputId: privateInput },
        { inputId: receipt.inputId },
      ])

      expect(provider.requestAt(1).messages.at(-1)).toMatchObject({ origin: receipt.origin })
    }),
  ))

test('a private command keeps the machine awake beside an unadmitted invitation', () =>
  run(
    Effect.gen(function* () {
      const { database, source, target } = yield* projectPair

      yield* appendEvents(database, target, [
        invite(source, 'a'),
        ...startedInput(privateInput, privateRun),
        startedTests(privateRun, 1),
        ended(privateRun),
      ])

      expect(yield* continuableWaits(database)).toBe(true)

      yield* appendEvents(database, target, [queued])

      expect(yield* continuableWaits(database)).toBe(false)
    }),
  ))

test('a private command resumes without admitting or blocking the interrupted invitation', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([
        () =>
          Stream.make(
            exec(
              'start',
              'await tools.background_command({ action: "start", command: "true", completion: "resume" })',
            ),
            responseEnded('ToolUse'),
          ),
        reply('Started.'),
        reply('Private result.'),
        reply('Checked.'),
      ])

      const { receipt, history, deliver, settled } = yield* interrupted(provider)

      const closed = yield* pollUntil(
        history,
        (events) => tagged(events, 'CommandSessionClosed').length === 1,
      )

      const followUp = tagged(closed, 'InputQueued').find((event) => event.background)

      expect(followUp).toMatchObject({
        mayCoordinate: true,
        background: [
          { id: tagged(closed, 'CommandSessionClosed')[0]?.sessionId, status: 'completed' },
        ],
      })

      const resumed = yield* settled(2)

      expect(queuedInputs(resumed)).toMatchObject([receipt])
      expect(JSON.stringify(provider.requestAt(2).messages)).not.toContain(receipt.text)

      yield* deliver()

      yield* settled(3)

      yield* deliver()

      expect(tagged(yield* settled(3), 'InputAccepted').map(({ inputId }) => inputId)).toEqual([
        privateInput,
        (yield* Effect.fromNullishOr(followUp)).inputId,
        receipt.inputId,
      ])

      expect(provider.requests).toHaveLength(4)
    }),
  ))

test('a private account change withdraws the invitation and refuses its ID after a fresh delivery', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([changed, reply('Fresh.')])

      const { receipt, source, settled, deliver } = yield* interrupted(provider, [queued])
      const failed = yield* settled(1)
      const fresh = invite(source, 'b')

      expect(queuedInputs(failed)).toMatchObject([queued])

      yield* deliver(fresh)

      yield* settled(2)

      const replay = yield* Effect.result(deliver())

      expect({ failed: failed.slice(-3), replay }).toMatchObject({
        failed: [
          { _tag: 'ProviderAccountChanged' },
          { _tag: 'InputWithdrawn', inputId: receipt.inputId },
          { _tag: 'RunEnded', failure: { reason: 'AccountChanged' } },
        ],
        replay: { _tag: 'Failure', failure: { reason: 'InvalidInput' } },
      })

      expect(tagged(yield* settled(2), 'InputAccepted').map(({ inputId }) => inputId)).toEqual([
        privateInput,
        fresh.inputId,
      ])

      expect(provider.requests).toHaveLength(2)
    }),
  ))

const rejectWithdrawal: Statement.Transformer = (statement, sql) => {
  const [query, values] = statement.compile()

  const withdraw = values.some(
    (value) => typeof value === 'string' && value.includes('"InputWithdrawn"'),
  )

  return Effect.succeed(
    query.includes('INSERT INTO thread_events') && withdraw
      ? sql`SELECT * FROM unavailable_withdrawal`
      : statement,
  )
}

test('rejecting the invitation withdrawal rolls back the account change and failed run end', () =>
  run(
    Effect.gen(function* () {
      const { history, receipt } = yield* interrupted(scriptedProvider([changed])).pipe(
        Effect.provideService(Statement.CurrentTransformer, rejectWithdrawal),
      )

      const events = yield* pollUntil(history, (saved) =>
        saved.some(({ _tag }) => _tag === 'RunPaused' || _tag === 'RunEnded'),
      )

      expect(tagged(events, 'RunPaused')).toMatchObject([{ reason: 'ThreadStoreFailed' }])
      expect(tagged(events, 'ProviderAccountChanged')).toEqual([])
      expect(tagged(events, 'RunEnded')).toEqual([])
      expect(queuedInputs(events)).toMatchObject([receipt])
    }),
  ))

test('an invitation needs its own agent admission, not an unguarded restart or a shared batch', () => {
  const receipt = invite(queued.origin.thread, 'a')
  const events = sequenced([receipt, queued])

  expect(initialRunInput(sequenced([receipt]))).toEqual([])
  expect(initialRunInput(events, { agent: [receipt.inputId, queued.inputId] })).toEqual([])
  expect(initialRunInput(events, { agent: [queued.inputId] })).toMatchObject([queued])
})

test('a live private exit cannot claim the same numbered wait held by an invitation', () => {
  const invited = RunId.make('invited')
  const input = invite(queued.origin.thread, 'a')

  const command = {
    id: 44,
    name: 'Private',
    completion: 'resume',
    status: 'completed',
    startedAt: 1,
    finishedAt: 2,
  } as const

  const result = completionBatch({
    id: ThreadId.make('recipient'),
    commands: { pending: () => true, list: () => [] },
    exits: new Map([[44, command]]),
    waits: [{ id: 44, runId: invited, name: 'Team', inputId: null, ready: true, watch: null }],
    events: sequenced([
      input,
      { _tag: 'InputAccepted', runId: invited, inputId: input.inputId },
      startedTests(invited, 44, 'Team'),
      ended(invited),
      ...startedInput(privateInput, privateRun),
      startedTests(privateRun, 44, 'Private'),
      ended(privateRun),
    ]),
    continues: true,
    resumable: true,
  })

  expect(result.batch).toMatchObject([
    { _tag: 'CommandSessionClosed', runId: privateRun, sessionId: 44 },
  ])

  expect(result.released).toEqual([])
})

test('recovery does not attribute the previous private exit to an invitation that reused the command ID', () => {
  const source = ThreadId.make('source')
  const invited = RunId.make('invited')
  const input = invite(source, 'a')

  const events = sequenced([
    ...startedInput(privateInput, privateRun),
    {
      _tag: 'CommandSessionOpened',
      runId: privateRun,
      sessionId: 42,
      background: {
        id: 42,
        name: 'Private',
        command: 'true',
        completion: 'notify',
        startedAt: 1,
        status: 'running',
        lastLine: '',
      },
    },
    {
      _tag: 'CommandSessionClosed',
      sessionId: 42,
      runId: privateRun,
      reason: 'Exited',
      background: { name: 'Private', completion: 'notify', status: 'completed', finishedAt: 2 },
    },
    ended(privateRun),
    input,
    { _tag: 'InputAccepted', runId: invited, inputId: input.inputId },
    startedTests(invited, 42, 'Invited'),
    ended(invited),
  ])

  const { batch } = completionBatch({
    id: ThreadId.make('recipient'),
    events,
    exits: new Map(),
    commands: { pending: () => false, list: () => [] },
    waits: [{ id: 42, runId: invited, name: 'Invited', inputId: null, ready: true, watch: null }],
    resumable: true,
    continues: true,
  })

  expect(batch.at(-1)).toMatchObject({
    origin: input.origin,
    mayNotify: true,
    background: [{ id: 42, status: 'error', lost: true, name: 'Invited' }],
  })
})

test('restart discards unbound invitation wakes without losing ordinary request and private waits', () =>
  run(
    Effect.gen(function* () {
      const { source, target, database, directory } = yield* projectPair
      const first = invite(source, 'a')
      const second = invite(source, 'b')
      const other = invite(source, 'c', ObjectiveId.make('goal:other'))
      const requested = RunId.make('requested')

      yield* appendEvents(database, target, [
        ...[first, second, other].flatMap((input, index) => {
          const runId = RunId.make('invited-' + index)

          return [
            input,
            { _tag: 'InputAccepted', runId, inputId: input.inputId } as const,
            startedTests(runId, 10 + index),
            startedTests(runId, 20 + index),
            ended(runId),
          ]
        }),
        ...fromPeer(InputId.make('ordinary'), requested, source),
        startedTests(requested, 30),
        ended(requested),
        ...startedInput(privateInput, privateRun),
        startedTests(privateRun, 40),
        ended(privateRun),
      ])

      const provider = scriptedProvider([reply('Requested.'), reply('Private.')])
      const execution = yield* serve(database, provider, directory)

      const events = yield* pollUntil(
        savedEvents(database, target),
        (history) => tagged(history, 'RunEnded').length === 7 && !execution.agentBusy(target),
      )

      const batches = tagged(events, 'InputQueued').flatMap(
        ({ background, mayCoordinate, mayNotify }) =>
          background
            ? [
                {
                  ids: background.map(({ id }) => id),
                  ...(mayCoordinate && { mayCoordinate }),
                  ...(mayNotify && { mayNotify }),
                },
              ]
            : [],
      )

      expect(batches).toEqual([
        { ids: [30], mayNotify: true },
        { ids: [40], mayCoordinate: true },
      ])
    }),
  ))
