import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadStore, ThreadStoreError } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Array as Arr, Context, Deferred, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import { readOnlyDelivery } from './agent-delivery.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import { makeRequestTracker } from './request-reconciliation.ts'
import { createThread, pollUntil, run, tagged, threadProject } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { queuedOutcome, sent as sentTo } from './thread-requests.events.fixture.ts'

test('a failed resume cannot use its own ownership hint to bypass retry backoff', () =>
  run(
    Effect.gen(function* () {
      const { database, id: source } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const changes = makeThreadChanges()
      const first = yield* Deferred.make<void>()
      const resumed = yield* Deferred.make<void>()
      let attempts = 0

      yield* store.appendBatch(source, [
        { _tag: 'InputAccepted', runId, inputId: InputId.make('user') },
        sent(false),
        ...wait,
        {
          _tag: 'ThreadRequestClosed',
          request,
          status: 'completed',
          targetRun: RunId.make('client-run'),
        },
      ])

      yield* makeRequestTracker(database, store, makeCoordination(database), {
        changes,
        agentBusy: () => false,
        fetchBase: () => Effect.succeedNone,
        place: () => Effect.die('Unexpected placement'),
        cancelAgent: () => Effect.die('Unexpected cancellation'),
        submitAgent: () => Effect.die('Unexpected submission'),
        resumeAcceptedAgent: () => Effect.die('Unexpected input recovery'),
        resumeAgent: (id) =>
          Effect.gen(function* () {
            attempts++

            if (attempts === 1) {
              changes.publish(id, 'Durable')

              yield* Deferred.succeed(first, undefined)

              return yield* new WorkspaceError({ reason: 'Busy' })
            }

            yield* store
              .append(id, {
                _tag: 'ToolCallFinished',
                runId,
                toolCallId,
                outcome: { _tag: 'Completed', content: '{"status":"completed"}' },
              })
              .pipe(Effect.orDie)

            yield* Deferred.succeed(resumed, undefined)
          }),
      })

      yield* Deferred.await(first)

      changes.publish(source, 'Interactive')

      yield* TestClock.adjust('0 millis')

      expect(attempts).toBe(1)

      yield* TestClock.adjust('1 second')

      yield* Deferred.await(resumed)

      expect(attempts).toBe(2)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('a request watches only the two involved threads and workspace-wide changes', () =>
  run(
    Effect.gen(function* () {
      const source = ThreadId.make('source')
      const target = ThreadId.make('target')
      const other = ThreadId.make('other')
      const changes = makeThreadChanges()
      const inbox = yield* changes.subscribeWorkspace(() => false, [source, target])

      changes.publish(other, 'Durable')

      changes.publish(target, 'Interactive')

      expect([...(yield* inbox.take)]).toEqual(['Interactive'])

      changes.publish(other, 'Interactive')

      changes.publish(source, 'Durable')

      expect([...(yield* inbox.take)]).toEqual(['Durable'])

      changes.publishWorkspace('Resume')

      expect([...(yield* inbox.take)]).toEqual(['Resume'])
    }),
  ))

const request = InputId.make('sent')
const inputId = InputId.make('outcome:sent')
const runId = RunId.make('sender')
const followUp = RunId.make('follow-up')
const toolCallId = ToolCallId.make('join')
const ended: ThreadEventData = { _tag: 'RunEnded', runId }
const closed: ThreadEventData = { _tag: 'ThreadRequestClosed', request, status: 'completed' }
const skipped: ThreadEventData = { _tag: 'ThreadNotificationSkipped', request }
const accepted: ThreadEventData = { _tag: 'InputAccepted', inputId, runId: followUp }

const sent = (notify: boolean) => sentTo(runId, ThreadId.make('client'), request, notify)
const queued = queuedOutcome(ThreadId.make('client'), 'sent', '{}')

const wait: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'ItemCompleted',
    runId,
    responseId: ResponseId.make('waiting'),
    item: { _tag: 'ToolCall', toolCallId, name: 'wait_thread', arguments: { request } },
  },
  { _tag: 'ToolCallStarted', runId, toolCallId },
]

const waited = (content: string): ThreadEventData => ({
  _tag: 'ToolCallFinished',
  runId,
  toolCallId,
  outcome: { _tag: 'Completed', content },
})

const settledHistories: ReadonlyArray<ReadonlyArray<ThreadEventData>> = [
  [sent(false), closed, ended],
  [sent(true), closed, ended, skipped],
  [sent(true), closed, ended, queued, accepted, { _tag: 'RunCancelled', runId: followUp }],
  [
    sent(false),
    ...wait,
    closed,
    { _tag: 'InputAccepted', inputId: InputId.make('later'), runId: followUp },
    { _tag: 'RunEnded', runId: followUp },
  ],
]

const unsettledHistories: ReadonlyArray<ReadonlyArray<ThreadEventData>> = [
  [sent(false), ended],
  [sent(true), closed, ended],
  [sent(true), closed, ended, queued],
  [sent(true), closed, ended, queued, skipped],
  [sent(true), ...wait, closed, waited('{"request":"other","status":"completed"}'), ended],
  [sent(true), ...wait, closed, waited('{"request":"sent","status":"completed"}'), ended],
  [sent(false), closed, { _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'Paused' }],
  [
    sent(false),
    closed,
    {
      _tag: 'QuestionAsked',
      runId,
      toolCallId,
      questions: [{ question: 'Where?', field: 'ShortText', options: [] }],
    },
  ],
]

test('startup reads the complete history only of senders with unfinished or unreadable requests', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const read = new Set<ThreadId>()

      const seed = Effect.fnUntraced(function* (events: ReadonlyArray<ThreadEventData>) {
        const id = yield* createThread(database, cwd)

        yield* store.appendBatch(id, events)

        return id
      })

      yield* Effect.forEach(settledHistories, seed)

      const unsettled = yield* Effect.forEach(unsettledHistories, seed)
      const unreadable = yield* seed([sent(false), closed, ended])
      const db = new Database(database)

      try {
        db.run('INSERT INTO thread_events(thread_id, sequence, payload) VALUES (?, 4, ?)', [
          unreadable,
          '{"_tag":"RunEnded"',
        ])
      } finally {
        db.close()
      }

      yield* makeRequestTracker(
        database,
        {
          ...store,
          read: (id) =>
            Effect.suspend(() => {
              read.add(id)

              return store.read(id)
            }),
        },
        makeCoordination(database),
        {
          changes: makeThreadChanges(),
          agentBusy: () => true,
          fetchBase: () => Effect.succeedNone,
          place: () => Effect.never,
          cancelAgent: () => Effect.never,
          submitAgent: () => Effect.never,
          resumeAcceptedAgent: () => Effect.never,
          resumeAgent: () => Effect.never,
        },
      )

      expect([...read].sort()).toEqual([...unsettled, unreadable].sort())
    }),
  ))

const discarded = { ...skipped, captainDiscarded: true } as const

const cancellationServices = {
  ...readOnlyDelivery,
  fetchBase: () => Effect.succeedNone,
  place: () => Effect.die('Unexpected placement'),
  submitAgent: () => Effect.die('Unexpected submission'),
  resumeAgent: () => Effect.die('Unexpected resume'),
}

test('discarded open requests retry transient recipient reads and cancel without delivery', () =>
  run(
    Effect.gen(function* () {
      const { database, id: source, cwd } = yield* threadProject
      const target = yield* createThread(database, cwd)
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

      const events = yield* store.appendBatch(source, [
        sentTo(runId, target, request, true),
        discarded,
      ])

      const intent = Arr.getUnsafe(tagged(events, 'ThreadRequested'), 0)
      const entry = trackRequest(source, cwd, intent, true)
      let blocked = true

      const delivery = makeRequestDelivery(
        {
          ...store,
          read: (id) =>
            Effect.suspend(() =>
              id === target && blocked
                ? Effect.fail(
                    new ThreadStoreError({ operation: 'read', cause: 'Transient read error' }),
                  )
                : store.read(id),
            ),
        },
        makeCoordination(database),
        { ...cancellationServices, changes: makeThreadChanges() },
      )

      expect(yield* delivery.reconcile(entry).pipe(Effect.flip)).toMatchObject({
        operation: 'read',
      })

      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toEqual([])

      blocked = false

      yield* delivery.reconcile(entry)

      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'cancelled' },
      ])
    }),
  ))

test('a discarded outcome does not resume a sender still parked at its request wait', () =>
  run(
    Effect.gen(function* () {
      const { database, id: source, cwd } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

      const events = yield* store.appendBatch(source, [
        { _tag: 'InputAccepted', runId, inputId: InputId.make('user') },
        sent(true),
        ...wait,
        closed,
        discarded,
      ])

      const delivery = makeRequestDelivery(store, makeCoordination(database), {
        ...cancellationServices,
        changes: makeThreadChanges(),
      })

      const intent = Arr.getUnsafe(tagged(events, 'ThreadRequested'), 0)

      expect(yield* delivery.reconcile(trackRequest(source, cwd, intent, true))).toBe(true)
    }),
  ))

test('startup does not restore the wait of a request the user discarded', () =>
  run(
    Effect.gen(function* () {
      const { database, id: source, cwd } = yield* threadProject
      const target = yield* createThread(database, cwd)
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

      yield* store.appendBatch(source, [sentTo(runId, target, request, true), ...wait, discarded])

      yield* makeRequestTracker(database, store, makeCoordination(database), {
        ...cancellationServices,
        changes: makeThreadChanges(),
        agentBusy: () => true,
      })

      yield* pollUntil(
        store.read(source),
        (events) => tagged(events, 'ThreadRequestClosed').length === 1,
      )

      expect(yield* store.awaitedRequests(source)).toEqual(new Set())

      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'cancelled' },
      ])

      expect(tagged(yield* store.read(target), 'InputQueued')).toEqual([])
    }),
  ))
