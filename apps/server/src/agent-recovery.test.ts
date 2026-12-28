import { expect, test } from 'bun:test'

import { initialRunInput } from '@harness/agent-loop/thread-projections'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect } from 'effect'

import { scriptedProvider, stop } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { sequenced } from '../../../packages/agent-loop/src/thread-events.test-utils.ts'
import { accepted, deliveryFixture, queued } from './agent-delivery.fixture.ts'
import { prepareAgentDelivery } from './agent-delivery.ts'
import { run } from './scenario.test-utils.ts'

const { runId, inputId } = accepted
const denied = new WorkspaceError({ reason: 'Unauthorized' })

test('reauthorizes the original run and resumes once without a second acceptance', async () => {
  const provider = scriptedProvider([stop])

  await run(
    Effect.gen(function* () {
      const { append, recover, released, events } = yield* deliveryFixture(provider)

      yield* append([queued, accepted])

      expect((yield* Effect.flip(recover(denied))).reason).toBe('Unauthorized')

      yield* released

      expect(yield* events).toMatchObject([queued, accepted])

      yield* recover()

      yield* released

      yield* recover(Effect.die('Should not restart completed work'))

      yield* released

      const saved = yield* events

      expect(saved.filter((event) => event._tag === 'InputAccepted')).toMatchObject([accepted])
      expect(saved.at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0).runId).toBe(runId)

      expect(provider.requestAt(0).messages.at(-1)).toMatchObject({
        _tag: 'RunNote',
        origin: queued.origin,
      })
    }),
  )
})

test('commits the missing run end without issuing a second provider request', async () => {
  const provider = scriptedProvider([])

  await run(
    Effect.gen(function* () {
      const { append, recover, released, events } = yield* deliveryFixture(provider)

      yield* append([
        queued,
        accepted,
        {
          _tag: 'ResponseEnded',
          runId,
          responseId: ResponseId.make('final'),
          decision: 'End',
          model: 'stub',
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
          promptCharacters: 42,
        },
      ])

      yield* recover()

      yield* released

      expect((yield* events).slice(3)).toMatchObject([{ _tag: 'RunEnded', runId }])
      expect(provider.requests).toHaveLength(0)
    }),
  )
})

test('a stranded input cannot block new delivery or run without its own authorization', async () => {
  const provider = scriptedProvider([stop])

  await run(
    Effect.gen(function* () {
      const { append, submit, events, released, id, submitAgent } = yield* deliveryFixture(provider)
      const next = InputId.make('next')

      yield* append([queued])

      yield* submitAgent(
        id,
        [{ inputId: next, text: 'New work', origin: { ...queued.origin, request: next } }],
        Effect.void,
      )

      yield* released

      expect((yield* events).filter((event) => event._tag === 'InputAccepted')).toMatchObject([
        { inputId: next },
      ])

      expect((yield* Effect.flip(submit(denied))).reason).toBe('Unauthorized')

      yield* released

      expect((yield* events).at(-1)).toMatchObject({ _tag: 'InputWithdrawn', inputId })
      expect(provider.requests).toHaveLength(1)
    }),
  )
})

const human = {
  _tag: 'InputQueued',
  inputId,
  text: queued.text,
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
} as const

test('a client receipt cannot stand in for an agent delivery with identical ID and text', async () => {
  const provider = scriptedProvider([])

  await run(
    Effect.gen(function* () {
      const { append, recover, submit, events, released } = yield* deliveryFixture(provider)

      yield* append([human, accepted])

      yield* recover(Effect.die('A client input is not recoverable here'))

      yield* released

      yield* append([{ _tag: 'RunEnded', runId }])

      expect((yield* Effect.flip(submit())).reason).toBe('InvalidInput')
      expect(yield* events).toMatchObject([human, accepted, { _tag: 'RunEnded', runId }])
      expect(provider.requests).toHaveLength(0)
    }),
  )
})

const other = InputId.make('user')
const toolCallId = ToolCallId.make('ask')

const blocked: ReadonlyArray<readonly [string, ThreadEventData]> = [
  ['pause', { _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'Stopped' }],
  ['failure', { _tag: 'RunEnded', runId, failure: { reason: 'InvalidRequest', message: 'Bad' } }],
  ['cancellation', { _tag: 'RunCancelled', runId }],
  ['queued user work', { ...human, inputId: other }],
  ['steering', { ...accepted, inputId: other }],
  ['a later run', { ...accepted, inputId: other, runId: RunId.make('later') }],
  ['an answer', { _tag: 'QuestionAnswered', runId, toolCallId, inputId: other, text: 'Paris' }],
  [
    'a worker',
    { _tag: 'TaskDelegated', runId, toolCallId, worker: ThreadId.make('worker'), task: 'Review' },
  ],
  [
    'a question',
    {
      _tag: 'QuestionAsked',
      runId,
      toolCallId,
      questions: [{ question: 'Where?', field: 'ShortText', options: [] }],
    },
  ],
]

test.each(blocked)('startup leaves the accepted run alone after %s', (_, event) => {
  const started = Deferred.makeUnsafe<void, WorkspaceError>()

  const prepared = Effect.runSync(
    prepareAgentDelivery(
      sequenced([queued, accepted, event]),
      {
        _tag: 'Agent',
        delivery: 'Recover',
        inputId,
        id: ThreadId.make('recipient'),
        authorize: Effect.die('Unexpected authorization'),
        started,
      },
      false,
    ),
  )

  expect(prepared).toBe(false)
  expect(Deferred.isDoneUnsafe(started)).toBe(true)
})

const outcome = {
  ...queued,
  inputId: InputId.make('outcome:request'),
  origin: { ...queued.origin, kind: 'Outcome' },
} as const

const withdrawal = {
  source: outcome.origin.thread,
  queuedOnly: true,
  outcomeOf: outcome.origin.request,
}

const anotherThread = { ...outcome.origin, thread: ThreadId.make('other') }
const anotherRequest = { ...outcome.origin, request: other }

const kept: ReadonlyArray<readonly [string, ReadonlyArray<ThreadEventData>]> = [
  ['accepted', [outcome, { ...accepted, inputId: outcome.inputId }]],
  ['written by a user', [{ ...human, inputId: outcome.inputId }]],
  ['from another thread', [{ ...outcome, origin: anotherThread }]],
  ['about another request', [{ ...outcome, origin: anotherRequest }]],
]

test.each(kept)('withdrawing a notification keeps an input that is %s', (_, events) =>
  run(
    Effect.gen(function* () {
      const { append, cancel, events: history } = yield* deliveryFixture(scriptedProvider([]))
      const saved = yield* append(events)

      expect(yield* cancel(outcome.inputId, withdrawal)).toBe('unchanged')
      expect(yield* history).toEqual(saved)
    }),
  ),
)

test('delivery holds an input queued before an account change until newer input arrives', () => {
  const changed = RunId.make('changed')
  const later = RunId.make('later')

  const history: ReadonlyArray<ThreadEventData> = [
    queued,
    { _tag: 'ProviderAccountChanged', runId: changed },
    {
      _tag: 'RunEnded',
      runId: changed,
      failure: { reason: 'AccountChanged', message: 'The account changed.' },
    },
  ]

  const newer: ReadonlyArray<ThreadEventData> = [
    { ...human, inputId: other },
    { _tag: 'InputAccepted', inputId: other, runId: later },
    { _tag: 'RunEnded', runId: later },
  ]

  const admitted = (events: ReadonlyArray<ThreadEventData>) =>
    initialRunInput(sequenced(events), { agent: [inputId] }).map((input) => input.inputId)

  expect(admitted(history)).toEqual([])
  expect(admitted([...history, ...newer])).toEqual([inputId])
})
