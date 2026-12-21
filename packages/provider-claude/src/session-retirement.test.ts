import { expect, test } from 'bun:test'

import { ModelProvider, modelRouterLayer, ProviderError } from '@harness/agent-loop/model-provider'
import { ThreadId } from '@harness/contracts/ids'
import { Clock, Deferred, Effect, Fiber } from 'effect'

import {
  assistant,
  outcome,
  readEvents,
  request,
  stubLayer,
  toolResponse,
  user,
  withStubLog,
} from './provider-claude.fixture.ts'
import { makeClaudeSessionPool } from './session-cache.ts'
import type { Parked } from './session-cache.ts'

test('five threads in one directory return tool results to the processes that requested them', () =>
  Effect.gen(function* () {
    const pending = ['one', 'two', 'three', 'four', 'five'].map((id) =>
      request([user('tool')], { threadId: ThreadId.make(id) }),
    )

    yield* Effect.forEach(pending, readEvents)

    for (const input of pending) {
      const result = request(
        [...input.messages, assistant(input, [toolResponse(0)]), outcome(0, input.threadId)],
        { threadId: input.threadId },
      )

      const events = yield* readEvents(result)

      expect(events.find((event) => event._tag === 'ItemClosed')?.item).toEqual({
        _tag: 'AssistantText',
        text: JSON.stringify([{ id: 'mcp-10', value: input.threadId, failed: false }]),
      })
    }
  }).pipe(Effect.provide(stubLayer()), Effect.runPromise))

test('ending a run releases an unfinished exchange and keeps a ready process warm', async () => {
  const { output } = await withStubLog((path) =>
    Effect.gen(function* () {
      const provider = yield* ModelProvider
      const model = 'claude-opus-5-5'
      const pending = request([user('tool')], { model, threadId: ThreadId.make('pending') })
      const ready = request([user('follow-up')], { model, threadId: ThreadId.make('ready') })

      yield* readEvents(pending)

      yield* readEvents(ready)

      yield* provider.discardToolExchange?.(ready) ?? Effect.void

      yield* provider.discardToolExchange?.(pending) ?? Effect.void

      const next = request(
        [
          ...ready.messages,
          assistant(ready, [{ _tag: 'AssistantText', text: 'turn 1' }]),
          user('follow-up'),
        ],
        { model, threadId: ready.threadId },
      )

      const events = yield* readEvents(next)

      expect(events.find((event) => event._tag === 'ItemClosed')?.item).toEqual({
        _tag: 'AssistantText',
        text: 'turn 2',
      })

      return yield* Effect.promise(() => Bun.file(path).text())
    }).pipe(
      Effect.provide(modelRouterLayer([stubLayer({ env: { STUB_LOG: path } })])),
      Effect.runPromise,
    ),
  )

  expect(output.match(/"interrupt":true/gu) ?? []).toHaveLength(1)
})

test('keeps stream exclusion and a late charge with their directory and thread across builds', () =>
  Effect.gen(function* () {
    const owner = yield* Effect.scope
    const clock = yield* Clock.Clock
    const pool = makeClaudeSessionPool(owner)
    const first = pool(owner, clock, 'first')
    const rebuilt = pool(owner, clock, 'first')
    const other = pool(owner, clock, 'second')
    const id = ThreadId.make('same')

    yield* first.acquire(id)

    yield* other.acquire(id)

    expect(yield* Effect.result(rebuilt.acquire(id))).toMatchObject({
      _tag: 'Failure',
      failure: { reason: 'ThreadBusy' },
    })

    first.recordBilling(id, new ProviderError({ reason: 'BillingRestricted', message: 'Overage' }))

    yield* other.checkBilling(id)

    yield* rebuilt.checkBilling(ThreadId.make('other'))

    expect(yield* Effect.result(rebuilt.checkBilling(id))).toMatchObject({
      _tag: 'Failure',
      failure: { reason: 'BillingRestricted' },
    })

    yield* first.checkBilling(id)
  }).pipe(Effect.scoped, Effect.runPromise))

test('slow retirements block reuse of their threads and limit background cleanup', () =>
  Effect.gen(function* () {
    const owner = yield* Effect.scope
    const clock = yield* Clock.Clock
    const pool = makeClaudeSessionPool(owner)
    const first = pool(owner, clock, 'first')
    const second = pool(owner, clock, 'second')
    const incoming = pool(owner, clock, 'incoming')
    const release = yield* Deferred.make<void>()

    const session: Parked = {
      state: { _tag: 'Ready', signature: 'fixture', prefix: { length: 1, hash: 'prefix' } },
      held: undefined,
      process: {
        read: Effect.never,
        write: () => Effect.void,
        isRunning: Effect.succeed(true),
        close: Effect.void,
        retire: Deferred.await(release),
      },
    }

    for (const name of ['one', 'two', 'three', 'four']) {
      yield* first.park(ThreadId.make(name), session)
    }

    for (const name of ['five', 'six', 'seven', 'eight']) {
      yield* second.park(ThreadId.make(name), session)
    }

    const start = Effect.forkChild({ startImmediately: true })
    const ninth = yield* start(incoming.park(ThreadId.make('nine'), session))
    const tenth = yield* start(incoming.park(ThreadId.make('ten'), session))
    const eleventh = yield* start(incoming.park(ThreadId.make('eleven'), session))
    const reopening = yield* start(pool(owner, clock, 'first').take(ThreadId.make('one')))
    const ready = [ninth, tenth, eleventh, reopening].map((fiber) => fiber.pollUnsafe()?._tag)

    yield* Deferred.succeed(release, undefined)

    yield* Fiber.joinAll([ninth, tenth, eleventh])

    expect(ready).toEqual(['Success', 'Success', undefined, undefined])
    expect(yield* Fiber.join(reopening)).toBeUndefined()
    expect((yield* first.take(ThreadId.make('four')))?.state._tag).toBe('Ready')
  }).pipe(Effect.scoped, Effect.runPromise))
