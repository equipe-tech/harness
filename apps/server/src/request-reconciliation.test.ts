import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Context, Deferred, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import { makeRequestTracker } from './request-reconciliation.ts'
import { createThread, run, threadProject } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'

test('a failed resume cannot use its own ownership hint to bypass retry backoff', () =>
  run(
    Effect.gen(function* () {
      const { database, id: source } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const changes = makeThreadChanges()
      const request = InputId.make('sent')
      const runId = RunId.make('sender')
      const toolCallId = ToolCallId.make('join')
      const first = yield* Deferred.make<void>()
      const resumed = yield* Deferred.make<void>()
      let attempts = 0

      yield* store.appendBatch(source, [
        { _tag: 'InputAccepted', runId, inputId: InputId.make('user') },
        {
          _tag: 'ThreadRequested',
          runId,
          toolCallId: ToolCallId.make('send'),
          target: ThreadId.make('client'),
          request,
          text: 'Check',
          notify: false,
        },
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('waiting'),
          item: { _tag: 'ToolCall', toolCallId, name: 'wait_thread', arguments: { request } },
        },
        { _tag: 'ToolCallStarted', runId, toolCallId },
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

const sent = (notify: boolean): ThreadEventData => ({
  _tag: 'ThreadRequested',
  runId,
  toolCallId: ToolCallId.make('send'),
  target: ThreadId.make('client'),
  request,
  text: 'Check',
  notify,
})

const queued: ThreadEventData = {
  _tag: 'InputQueued',
  inputId,
  text: '{}',
  origin: { thread: ThreadId.make('client'), request, kind: 'Outcome' },
  delivery: 'FollowUp',
  attachments: [],
  mentions: [],
}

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

const longResult = JSON.stringify({
  request: 'sent',
  status: 'completed',
  answer: 'x'.repeat(4096),
})

const settledHistories: ReadonlyArray<ReadonlyArray<ThreadEventData>> = [
  [sent(false), closed, ended],
  [sent(true), closed, ended, skipped],
  [sent(true), closed, ended, queued, accepted, { _tag: 'RunCancelled', runId: followUp }],
  [sent(true), ...wait, closed, waited('{"request":"sent","status":"completed"}'), ended],
]

const unsettledHistories: ReadonlyArray<ReadonlyArray<ThreadEventData>> = [
  [sent(false), ended],
  [sent(true), closed, ended],
  [sent(true), closed, ended, queued],
  [sent(true), closed, ended, queued, skipped],
  [sent(true), ...wait, closed, waited('{"request":"other","status":"completed"}'), ended],
  [
    sent(false),
    ...wait,
    closed,
    { _tag: 'InputAccepted', inputId: InputId.make('later'), runId: followUp },
    { _tag: 'RunEnded', runId: followUp },
  ],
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

      const compressed = yield* seed([sent(true), ...wait, closed, waited(longResult), ended])
      const unsettled = yield* Effect.forEach(unsettledHistories, seed)
      const unreadable = yield* seed([sent(false), closed, ended])
      const db = new Database(database)

      try {
        expect(
          db
            .query(
              'SELECT sequence FROM thread_events WHERE thread_id = ? AND output_zstd NOT NULL',
            )
            .values(compressed),
        ).toEqual([[5]])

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
