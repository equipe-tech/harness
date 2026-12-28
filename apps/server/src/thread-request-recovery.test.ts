import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { rename } from 'node:fs/promises'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  stop,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  appendEvents,
  createThread,
  pollUntil,
  resultOf,
  run,
  startedInput,
  tagged,
} from './scenario.test-utils.ts'
import { ended, queuedOutcome, sent } from './thread-requests.events.fixture.ts'
import { projectPair, requestServer } from './thread-requests.fixture.ts'

test('reopens the recorded request once after a crash and returns its answer once', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const request = InputId.make('recorded')

      yield* ThreadStore.use((store) =>
        store.appendBatch(source, [
          {
            _tag: 'ThreadRequested',
            request,
            target,
            runId: RunId.make('sending'),
            toolCallId: ToolCallId.make('ask'),
            text: 'Get status',
            notify: true,
          },
          { _tag: 'RunEnded', runId: RunId.make('sending') },
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      const provider = scriptedProvider([
        () => Stream.make(assistantText('Compatible.'), responseEnded()),
        stop,
      ])

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { execution, store } = yield* requestServer(database, directory, provider)

          const events = yield* pollUntil(
            store.read(source),
            (history) =>
              history.filter((event) => event._tag === 'RunEnded').length === 2 &&
              !execution.agentBusy?.(source),
          )

          expect(events.filter((event) => event._tag === 'ThreadRequestClosed')).toMatchObject([
            { status: 'completed', answer: 'Compatible.' },
          ])

          expect(events.filter((event) => event._tag === 'InputQueued')).toMatchObject([
            { origin: { thread: target, request, kind: 'Outcome' } },
          ])

          expect(provider.requestAt(1).tools.map((tool) => tool.name)).not.toContain(
            'message_thread',
          )
        }),
      )

      const { store } = yield* requestServer(database, directory, provider)

      expect(
        (yield* store.read(target)).filter((event) => event._tag === 'InputAccepted'),
      ).toMatchObject([{ inputId: request }])

      expect(provider.requests).toHaveLength(2)
    }),
  ))

test('recovery checks sender access but needs no target for an accepted failed-start notification', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, allow, project } = yield* projectPair
      const request = InputId.make('start')
      const target = ThreadId.make('unplaced')
      const inputId = InputId.make('outcome:start')
      const runId = RunId.make('follow-up')

      yield* ThreadStore.use((store) =>
        store.appendBatch(source, [
          {
            _tag: 'ThreadRequested',
            runId: RunId.make('sending'),
            toolCallId: ToolCallId.make('create'),
            request,
            target,
            text: 'Review.',
            notify: true,
            title: 'Review',
            create: {
              inputId: request,
              project,
              checkout: { _tag: 'Current' },
              text: 'Review.',
              model: 'missing',
              thinking: 'low',
              speed: 'standard',
            },
          },
          { _tag: 'ThreadRequestClosed', request, status: 'failed' },
          {
            _tag: 'InputQueued',
            inputId,
            text: JSON.stringify({ thread: target, request, status: 'failed' }),
            origin: { thread: target, request, kind: 'Outcome' },
            delivery: 'FollowUp',
            mentions: [],
            attachments: [],
          },
          { _tag: 'InputAccepted', inputId, runId },
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      const provider = scriptedProvider([stop])

      yield* allow(false)

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { execution, store } = yield* requestServer(database, directory, provider)

          yield* pollUntil(store.read(source), () => !execution.agentBusy?.(source))

          expect(provider.requests).toHaveLength(0)
        }),
      )

      yield* allow(true)

      const { execution, store } = yield* requestServer(database, directory, provider)
      const history = yield* pollUntil(store.read(source), () => !execution.agentBusy?.(source))

      expect(provider.requests).toMatchObject([{ threadId: source, runId }])

      expect(history.filter((event) => event._tag === 'InputAccepted')).toMatchObject([
        { inputId, runId },
      ])

      expect(history.filter((event) => event._tag === 'RunEnded')).toMatchObject([{ runId }])
    }),
  ))

test('an unreadable sender does not block startup or recovery for another sender', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, project } = yield* projectPair

      const bad = yield* createThread(database, project)

      const request = InputId.make('healthy')

      const intent = {
        _tag: 'ThreadRequested',
        request,
        runId: RunId.make('sender-run'),
        target,
        text: 'Check status',
        toolCallId: ToolCallId.make('status'),
        notify: false,
      } as const

      yield* ThreadStore.use((store) =>
        Effect.gen(function* () {
          yield* store.append(bad, { ...intent, request: InputId.make('unreadable') })

          yield* store.append(source, intent)
        }),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      const db = new Database(database)

      try {
        db.run(
          'INSERT INTO thread_events(thread_id, sequence, recorded_at, payload) VALUES (?, 2, 1, ?)',
          [bad, JSON.stringify({ _tag: 'UnknownEvent' })],
        )
      } finally {
        db.close()
      }

      const provider = scriptedProvider([stop])
      const { store } = yield* requestServer(database, directory, provider)

      expect((yield* Effect.flip(store.read(bad))).operation).toBe('read')

      const events = yield* pollUntil(store.read(source), (history) =>
        history.some((event) => event._tag === 'ThreadRequestClosed'),
      )

      expect(events.filter((event) => event._tag === 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'completed' },
      ])

      expect(provider.requests).toHaveLength(1)
    }),
  ))

const wait = {
  runId: RunId.make('sender-run'),
  toolCallId: ToolCallId.make('join'),
  request: InputId.make('sent'),
}

const completed = {
  _tag: 'ThreadRequestClosed',
  request: wait.request,
  status: 'completed',
  targetRun: RunId.make('client-run'),
} as const

const recoverWait = (
  saved: ReadonlyArray<ThreadEventData>,
  expected: (thread: ThreadId) => string,
) =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const inputId = InputId.make('human')
      const responseId = ResponseId.make('response')
      const { runId, request, toolCallId } = wait

      yield* ThreadStore.use((store) =>
        store.appendBatch(source, [
          {
            _tag: 'InputQueued',
            inputId,
            text: 'Check progress.',
            delivery: 'Interrupt',
            mentions: [],
            attachments: [],
          },
          { _tag: 'InputAccepted', inputId, runId },
          {
            _tag: 'ThreadRequested',
            runId,
            toolCallId: ToolCallId.make('ask'),
            request,
            target,
            text: 'Review.',
            notify: true,
          },
          {
            _tag: 'ItemCompleted',
            runId,
            responseId,
            item: { _tag: 'ToolCall', toolCallId, name: 'wait_thread', arguments: { request } },
          },
          {
            _tag: 'ResponseEnded',
            runId,
            responseId,
            decision: 'Continue',
            model: 'stub',
            usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
            promptCharacters: 42,
          },
          { _tag: 'ToolCallStarted', runId, toolCallId },
          ...saved,
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      const provider = scriptedProvider([stop])
      const { store, execution } = yield* requestServer(database, directory, provider)

      const history = yield* pollUntil(
        store.read(source),
        (events) =>
          events.some((event) => event._tag === 'RunEnded') && !execution.agentBusy?.(source),
      )

      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0).runId).toBe(runId)

      const outcome = { _tag: 'Completed', content: expected(target) } as const

      expect(resultOf(provider.requestAt(0), 'join')?.outcome).toEqual(outcome)
      expect(history.filter((event) => event._tag === 'InputQueued')).toMatchObject([{ inputId }])
      expect(history.filter((event) => event._tag === 'InputAccepted')).toHaveLength(1)

      expect(history.filter((event) => event._tag === 'ToolCallFinished')).toMatchObject([
        { toolCallId, runId, outcome },
      ])

      expect(yield* store.read(target)).toEqual([])
    }),
  )

test('startup resumes a saved wait result on its original run without another delivery', () => {
  const content = '{"request":"sent","status":"completed"}'

  return recoverWait(
    [
      completed,
      {
        _tag: 'ToolCallFinished',
        toolCallId: wait.toolCallId,
        runId: wait.runId,
        outcome: { _tag: 'Completed', content },
      },
    ],
    () => content,
  )
})

test('startup gives a saved outcome to the pending wait before notifying', () =>
  recoverWait([completed], (thread) =>
    JSON.stringify({ thread, request: 'sent', status: 'completed', run: 'client-run' }),
  ))

test('startup restores a pending wait even when an unavailable outcome cannot notify', () =>
  recoverWait(
    [{ _tag: 'ThreadRequestClosed', request: wait.request, status: 'unavailable' }],
    (thread) => JSON.stringify({ thread, request: 'sent', status: 'unavailable' }),
  ))

const consumedByWait: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'ItemCompleted',
    runId: wait.runId,
    responseId: ResponseId.make('joined'),
    item: {
      _tag: 'ToolCall',
      toolCallId: wait.toolCallId,
      name: 'wait_thread',
      arguments: { request: wait.request },
    },
  },
  { _tag: 'ToolCallStarted', runId: wait.runId, toolCallId: wait.toolCallId },
  {
    _tag: 'ToolCallFinished',
    runId: wait.runId,
    toolCallId: wait.toolCallId,
    outcome: { _tag: 'Completed', content: '{"request":"sent","status":"completed"}' },
  },
]

const skipped = { _tag: 'ThreadNotificationSkipped', request: wait.request } as const

test.each([
  { cause: 'collaboration is turned off', revoke: true, later: [] },
  { cause: 'a skip was already saved', revoke: false, later: [skipped] },
  { cause: 'a wait took the result', revoke: false, later: consumedByWait },
])('recovery withdraws the queued notification when $cause', ({ revoke, later }) =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, allow } = yield* projectPair
      const inputId = InputId.make('outcome:sent')

      yield* ThreadStore.use((store) =>
        store.appendBatch(source, [
          {
            _tag: 'ThreadRequested',
            runId: wait.runId,
            toolCallId: ToolCallId.make('ask'),
            request: wait.request,
            target,
            text: 'Review.',
            notify: true,
          },
          { ...completed, answer: 'Private.' },
          {
            _tag: 'InputQueued',
            inputId,
            origin: { thread: target, request: wait.request, kind: 'Outcome' },
            text: JSON.stringify({
              thread: target,
              request: 'sent',
              status: 'completed',
              run: 'client-run',
              answer: 'Private.',
            }),
            delivery: 'FollowUp',
            mentions: [],
            attachments: [],
          },
          ...later,
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      if (revoke) {
        yield* allow(false)
      }

      const provider = scriptedProvider([])
      const { store } = yield* requestServer(database, directory, provider)

      const history = yield* pollUntil(
        store.read(source),
        (events) =>
          events.some((event) => event._tag === 'InputWithdrawn') &&
          events.filter((event) => event._tag === 'ThreadNotificationSkipped').length === 1,
      )

      expect(history.filter((event) => event._tag === 'InputWithdrawn')).toMatchObject([
        { inputId },
      ])

      expect(history.filter((event) => event._tag === 'InputAccepted')).toEqual([])
      expect(provider.requests).toHaveLength(0)
    }),
  ),
)

test('an accepted outcome resumes once the missing checkout of its sender is back', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, project } = yield* projectPair
      const woken = RunId.make('woken')
      const user = RunId.make('user')
      const moved = project + '-moved'

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'check'),
        ended(user),
        { _tag: 'ThreadRequestClosed', request: InputId.make('check'), status: 'completed' },
        queuedOutcome(target, 'check', '{"request":"check"}'),
        { _tag: 'InputAccepted', inputId: InputId.make('outcome:check'), runId: woken },
      ])

      yield* Effect.promise(() => rename(project, moved))

      const provider = scriptedProvider([stop])
      const { store } = yield* requestServer(database, directory, provider)

      expect(provider.requests).toHaveLength(0)

      yield* Effect.promise(() => rename(moved, project))

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 2,
      )

      expect(tagged(events, 'RunEnded').at(-1)).toMatchObject({ runId: woken })
      expect(tagged(events, 'InputAccepted')).toHaveLength(2)
      expect(provider.requests).toHaveLength(1)
    }).pipe(Effect.timeout('8 seconds')),
  ))
