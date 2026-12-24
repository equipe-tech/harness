import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, Layer } from 'effect'

import { hold, scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { accepted, queued } from './agent-delivery.fixture.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import { run, serve } from './scenario.test-utils.ts'
import { projectPair } from './thread-requests.fixture.ts'

const { inputId: request, text } = queued
const { runId } = accepted

const cancellation = Effect.gen(function* () {
  const { database, directory, project, policy, source, target } = yield* projectPair
  const entered = yield* Deferred.make<void>()
  const provider = scriptedProvider([() => hold(entered)])
  const execution = yield* serve(database, provider, directory)
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

  const { submitAgent, resumeAgent, resumeAcceptedAgent, agentBusy, cancelAgent, changes } =
    execution

  if (!submitAgent || !resumeAgent || !resumeAcceptedAgent || !agentBusy || !cancelAgent) {
    return yield* Effect.die('Agent delivery unavailable')
  }

  const intent = yield* store.append(source, {
    _tag: 'ThreadRequested',
    runId: RunId.make('sending'),
    toolCallId: ToolCallId.make('ask'),
    target,
    request,
    text,
    notify: false,
  })

  if (intent._tag !== 'ThreadRequested') {
    return yield* Effect.die('Missing request')
  }

  const delivery = trackRequest(source, project, intent, true)
  const origin = { ...queued.origin, thread: source }

  const contact = (checked: boolean) =>
    policy.set({ project, change: { _tag: 'Recipient', thread: target, checked } })

  const services = {
    changes,
    submitAgent,
    resumeAgent,
    resumeAcceptedAgent,
    agentBusy,
    cancelAgent,
    place: () => Effect.die('Unexpected placement'),
  }

  const { cancel, reconcile } = makeRequestDelivery(store, policy, services)

  const revoked = makeRequestDelivery(store, policy, {
    ...services,
    cancelAgent: (...args) => Effect.andThen(contact(false), cancelAgent(...args)),
  })

  return {
    store,
    target,
    input: { ...queued, origin },
    events: store.read(target),
    sender: store.read(source),
    cancel: cancel(delivery),
    revokeThenCancel: revoked.cancel(delivery),
    restore: contact(true),
    revoke: contact(false),
    reconcile: reconcile(delivery),
    start: submitAgent(target, request, text, origin, Effect.void).pipe(
      Effect.andThen(Deferred.await(entered)),
    ),
    busy: () => agentBusy(target),
  }
})

test('withdraws an unaccepted input only with current contact and reports the actual change', () =>
  run(
    Effect.gen(function* () {
      const { store, target, input, events, cancel, revokeThenCancel, restore } =
        yield* cancellation

      yield* store.append(target, input)

      expect(yield* Effect.flip(revokeThenCancel)).toMatchObject({ reason: 'Unauthorized' })
      expect(yield* events).toMatchObject([input])

      yield* restore

      expect(yield* cancel).toBe('withdrawn')
      expect(yield* cancel).toBe('unchanged')
      expect(yield* events).toMatchObject([input, { _tag: 'InputWithdrawn', inputId: request }])
    }),
  ))

test('revocation after preflight neither signals the live run nor records cancellation', () =>
  run(
    Effect.gen(function* () {
      const { start, events, busy, cancel, revokeThenCancel, restore } = yield* cancellation

      yield* start

      const before = yield* events

      expect(yield* Effect.flip(revokeThenCancel)).toMatchObject({ reason: 'Unauthorized' })
      expect(yield* events).toEqual(before)
      expect(busy()).toBe(true)

      yield* restore

      expect(yield* cancel).toBe('cancelled')
      expect((yield* events).at(-1)?._tag).toBe('RunCancelled')
    }),
  ))

test('a denied saved cancellation leaves unfinished work untouched', () =>
  run(
    Effect.gen(function* () {
      const { store, target, input, events, cancel, revokeThenCancel, restore } =
        yield* cancellation

      const toolCallId = ToolCallId.make('unfinished')

      const before = yield* store.appendBatch(target, [
        input,
        accepted,
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('interrupted'),
          item: { _tag: 'ToolCall', toolCallId, name: 'read', arguments: {} },
        },
        { _tag: 'ToolCallStarted', runId, toolCallId },
      ])

      expect(yield* Effect.flip(revokeThenCancel)).toMatchObject({ reason: 'Unauthorized' })
      expect(yield* events).toEqual(before)

      yield* restore

      expect(yield* cancel).toBe('cancelled')

      expect((yield* events).slice(-2)).toMatchObject([
        { _tag: 'ToolCallFinished', toolCallId, outcome: { _tag: 'InterruptedByRestart' } },
        { _tag: 'RunCancelled', runId },
      ])
    }),
  ))

test('a first pause protects both the paused run and its later continuation', () =>
  run(
    Effect.gen(function* () {
      const { store, target, input, events, cancel } = yield* cancellation

      const paused = yield* store.appendBatch(target, [
        input,
        accepted,
        { _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'Paused' },
      ])

      expect(yield* cancel).toBe('unchanged')
      expect(yield* events).toEqual(paused)

      const resumed = yield* store.append(target, {
        _tag: 'QuestionAsked',
        runId,
        toolCallId: ToolCallId.make('later'),
        questions: [{ question: 'Where?', field: 'ShortText', options: [] }],
      })

      expect(yield* cancel).toBe('unchanged')
      expect(yield* events).toEqual([...paused, resumed])
    }),
  ))

test('reconciliation withdraws a stranded request before closing it as unavailable', () =>
  run(
    Effect.gen(function* () {
      const { store, target, input, events, sender, revoke, reconcile } = yield* cancellation
      const { origin: _origin, ...user } = input
      const other = { ...user, inputId: InputId.make('other') }

      yield* store.appendBatch(target, [input, other])

      yield* revoke

      yield* reconcile

      expect((yield* sender).at(-1)).toMatchObject({
        _tag: 'ThreadRequestClosed',
        request,
        status: 'unavailable',
      })

      expect(yield* events).toMatchObject([
        input,
        other,
        { _tag: 'InputWithdrawn', inputId: request },
      ])
    }),
  ))

test('revocation cleanup leaves an accepted request running', () =>
  run(
    Effect.gen(function* () {
      const { start, busy, events, sender, revoke, reconcile } = yield* cancellation

      yield* start

      const before = yield* events

      yield* revoke

      yield* reconcile

      expect((yield* sender).at(-1)).toMatchObject({
        _tag: 'ThreadRequestClosed',
        status: 'unavailable',
      })

      expect(yield* events).toEqual(before)
      expect(busy()).toBe(true)
    }),
  ))

test.each([
  { thread: ThreadId.make('different') },
  { request: InputId.make('different') },
  { kind: 'Outcome' as const },
])('revocation cleanup ignores a queued input with mismatched origin %j', (mismatch) =>
  run(
    Effect.gen(function* () {
      const { store, target, input, events, revoke, reconcile } = yield* cancellation

      const prior = yield* store.append(target, {
        ...input,
        origin: { ...input.origin, ...mismatch },
      })

      yield* revoke

      yield* reconcile

      expect(yield* events).toEqual([prior])
    }),
  ),
)
