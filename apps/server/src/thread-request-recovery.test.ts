import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  stop,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, resultOf, run } from './scenario.test-utils.ts'
import { projectPair, requestServer } from './thread-requests.fixture.ts'

test('reopens the recorded request once after a crash and returns only status with results disabled', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const request = InputId.make('recorded')

      yield* ThreadStore.use((store) =>
        store.append(source, {
          _tag: 'ThreadRequested',
          request,
          target,
          runId: RunId.make('sending'),
          toolCallId: ToolCallId.make('ask'),
          text: 'Get status',
          notify: true,
        }),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      const provider = scriptedProvider([
        () => Stream.make(assistantText('Private.'), responseEnded()),
        stop,
      ])

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { execution, store } = yield* requestServer(database, directory, provider)

          const events = yield* pollUntil(
            store.read(source),
            (history) =>
              history.some((event) => event._tag === 'RunEnded') && !execution.agentBusy?.(source),
          )

          expect(events.filter((event) => event._tag === 'ThreadRequestClosed')).toMatchObject([
            { status: 'completed' },
          ])

          expect(JSON.stringify(events)).not.toContain('Private.')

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

test('an unreadable sender does not block startup or recovery for another sender', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, project } = yield* projectPair

      const bad = yield* ThreadCatalog.use((catalog) =>
        catalog.create({
          cwd: project,
          systemPrompt: 'Unreadable.',
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        }),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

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

test('startup resumes a saved wait result on its original run without another delivery', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const inputId = InputId.make('human')
      const runId = RunId.make('sender-run')
      const responseId = ResponseId.make('response')
      const request = InputId.make('sent')
      const toolCallId = ToolCallId.make('join')
      const content = '{"request":"sent","status":"completed"}'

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
          {
            _tag: 'ThreadRequestClosed',
            request,
            status: 'completed',
            targetRun: RunId.make('client-run'),
          },
          { _tag: 'ToolCallFinished', toolCallId, runId, outcome: { _tag: 'Completed', content } },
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

      expect(resultOf(provider.requestAt(0), 'join')?.outcome).toEqual({
        _tag: 'Completed',
        content,
      })

      expect(history.filter((event) => event._tag === 'InputAccepted')).toHaveLength(1)
      expect(history.filter((event) => event._tag === 'ToolCallFinished')).toHaveLength(1)
      expect(yield* store.read(target)).toEqual([])
    }),
  ))
