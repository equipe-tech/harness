import { expect, test } from 'bun:test'

import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Deferred, Effect, Schema, Stream } from 'effect'

import {
  assistantText,
  hold,
  responseEnded,
  scriptedProvider,
  stop,
  stubModel,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, resultOf, run, threadProject } from './scenario.test-utils.ts'
import { projectPair, requestServer } from './thread-requests.fixture.ts'

const completed = (request: ModelRequest, call: string) => {
  const outcome = resultOf(request, call)?.outcome

  if (outcome?._tag !== 'Completed') {
    throw new Error(JSON.stringify(outcome))
  }

  return outcome.content
}

const receipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ request: InputId, thread: ThreadId })),
)

test('starts a separate coordinator, parks for its answer and consumes the notification exactly once', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id, directory } = yield* threadProject
      const policy = makeCoordination(database)

      const calls: Array<ModelRequest> = []

      const route = (request: ModelRequest) => {
        if (request.threadId !== id) {
          return Stream.make(assistantText('Verified.'), responseEnded())
        }

        calls.push(request)

        if (calls.length === 1) {
          return Stream.make(
            toolCall('start_thread', 'start', {
              title: 'Client',
              task: 'Check this API',
              checkout: 'current',
              notify: true,
            }),
            responseEnded('ToolUse'),
          )
        }

        if (calls.length === 2) {
          const created = receipt(completed(request, 'start'))

          return Stream.make(
            toolCall('wait_thread', 'join', { request: created.request }),
            responseEnded('ToolUse'),
          )
        }

        return stop()
      }

      const provider = scriptedProvider(Array.from({ length: 5 }, () => route))
      const { execution, store, catalog } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id, inputId: InputId.make('first'), text: 'Ask client.' })

      const history = yield* pollUntil(
        store.read(id),
        (events) => events.some((event) => event._tag === 'RunEnded') && !execution.agentBusy?.(id),
      )

      expect(history.filter((event) => event._tag === 'ThreadRequestClosed')).toMatchObject([
        { status: 'completed', answer: 'Verified.' },
      ])

      expect(history.filter((event) => event._tag === 'InputQueued')).toHaveLength(1)
      expect(calls).toHaveLength(3)

      const { request, thread } = receipt(completed(calls[1] ?? provider.requestAt(0), 'start'))

      expect(completed(calls[2] ?? provider.requestAt(0), 'join')).toBe(
        JSON.stringify({
          thread,
          request,
          status: 'completed',
          run: provider.requests.find((item) => item.threadId === thread)?.runId,
          answer: 'Verified.',
        }),
      )

      expect(yield* catalog.find(thread)).toMatchObject({ value: { coordinator: null } })

      expect(
        (yield* store.read(thread)).filter((event) => event._tag === 'InputQueued'),
      ).toMatchObject([
        { text: 'Check this API', origin: { thread: id, kind: 'Request', request } },
      ])

      expect((yield* policy.get(cwd)).groups).toMatchObject([{ threads: [id, thread].sort() }])

      expect(
        provider.requests.find((item) => item.threadId === thread)?.tools.map((tool) => tool.name),
      ).not.toContain('start_thread')
    }),
  ))

test('queued cancellation withdraws only the sender request and leaves the active user run alone', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const started = yield* Deferred.make<void>()

      const provider = scriptedProvider([
        () => hold(started),
        () =>
          Stream.make(
            toolCall('message_thread', 'send', { thread: target, text: 'Later' }),
            responseEnded('ToolUse'),
          ),
        (request) =>
          Stream.make(
            toolCall('cancel_thread_request', 'withdraw', {
              request: receipt(completed(request, 'send')).request,
            }),
            responseEnded('ToolUse'),
          ),
        stop,
      ])

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: target, inputId: InputId.make('busy'), text: 'Long task' })

      yield* Deferred.await(started)

      yield* execution.submit({
        id: source,
        inputId: InputId.make('coordinate'),
        text: 'Ask then cancel',
      })

      const events = yield* pollUntil(store.read(source), (history) =>
        history.some((event) => event._tag === 'RunEnded'),
      )

      expect(events.filter((event) => event._tag === 'ThreadRequestClosed')).toMatchObject([
        { status: 'cancelled' },
      ])

      expect(completed(provider.requestAt(3), 'withdraw')).toContain('"status":"withdrawn"')

      expect((yield* store.read(target)).map((event) => event._tag)).toEqual([
        'InputQueued',
        'InputAccepted',
      ])

      expect(execution.agentBusy?.(target)).toBe(true)
    }),
  ))

test('a withdrawn request frees a slot before its notification reaches the busy sender', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const started = yield* Deferred.make<void>()

      const send = (id: string) =>
        toolCall('message_thread', id, { thread: target, text: id, notify: true })

      const provider = scriptedProvider(
        [
          () => hold(started),
          () =>
            Stream.make(
              ...Array.from({ length: 8 }, (_, index) => send('ask-' + index)),
              responseEnded('ToolUse'),
            ),
          () => Stream.make(send('overflow'), responseEnded('ToolUse')),
          (request) =>
            Stream.make(
              toolCall('cancel_thread_request', 'withdraw', {
                request: receipt(completed(request, 'ask-0')).request,
              }),
              responseEnded('ToolUse'),
            ),
          () => Stream.make(send('replacement'), responseEnded('ToolUse')),
          stop,
          stop,
        ],
        [{ ...stubModel, contextWindow: 32_000 }],
      )

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: target, inputId: InputId.make('busy'), text: 'Long task' })

      yield* Deferred.await(started)

      yield* execution.submit({ id: source, inputId: InputId.make('send'), text: 'Coordinate' })

      const events = yield* pollUntil(store.read(source), (history) =>
        history.some((event) => event._tag === 'InputQueued' && event.origin?.kind === 'Outcome'),
      )

      const { request } = receipt(completed(provider.requestAt(2), 'ask-0'))

      expect(resultOf(provider.requestAt(3), 'overflow')?.outcome._tag).toBe('Failed')
      expect(completed(provider.requestAt(5), 'replacement')).toContain('"status":"queued"')

      expect(events.filter((event) => event._tag === 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'cancelled' },
      ])

      expect(events.filter((event) => event._tag === 'InputQueued')).toMatchObject([
        { text: 'Coordinate' },
        { origin: { request, kind: 'Outcome' } },
      ])
    }),
  ))

test('revoking contact while a target is busy blocks queued delivery and notification', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, allow } = yield* projectPair

      yield* Effect.gen(function* () {
        const ready = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()

        const provider = scriptedProvider([
          () =>
            Stream.fromEffect(Deferred.succeed(ready, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromEffect(Deferred.await(release)).pipe(Stream.drain)),
              Stream.concat(stop()),
            ),
          () =>
            Stream.make(
              toolCall('message_thread', 'send', { thread: target, text: 'Queued', notify: true }),
              responseEnded('ToolUse'),
            ),
          stop,
        ])

        const { execution, store } = yield* requestServer(database, directory, provider)

        yield* execution.submit({ id: target, inputId: InputId.make('occupied'), text: 'My task' })

        yield* Deferred.await(ready)

        yield* execution.submit({
          id: source,
          inputId: InputId.make('send'),
          text: 'Send to client',
        })

        const pending = yield* pollUntil(store.read(source), (history) =>
          history.some((event) => event._tag === 'RunEnded'),
        )

        expect(pending.filter((event) => event._tag === 'ThreadRequested')).toHaveLength(1)

        yield* allow(false)

        yield* Deferred.succeed(release, undefined)

        const closed = yield* pollUntil(store.read(source), (history) =>
          history.some((event) => event._tag === 'ThreadRequestClosed'),
        )

        expect(closed.filter((event) => event._tag === 'ThreadRequestClosed')).toMatchObject([
          { status: 'unavailable' },
        ])

        expect(
          (yield* store.read(target)).filter((event) => event._tag === 'InputQueued'),
        ).toMatchObject([{ text: 'My task' }])

        expect(provider.requests).toHaveLength(3)
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database)))
    }),
  ))

const groupedStart = (id: string, group: string) =>
  toolCall('start_thread', id, {
    title: 'Contract check',
    task: 'Test',
    checkout: 'current',
    group,
  })

test('starts a thread directly in the requested group and refuses an unknown one before recording it', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target: peer, policy, project } = yield* projectPair

      const { groups } = yield* policy.group({
        project,
        action: 'create',
        threads: [peer],
        name: 'Client',
      })

      const group = groups[0]?.id ?? 'missing'

      const calls: Array<ModelRequest> = []

      const route = (request: ModelRequest) => {
        if (request.threadId !== source) {
          return Stream.make(assistantText('Verified.'), responseEnded())
        }

        calls.push(request)

        if (calls.length === 1) {
          return Stream.make(
            groupedStart('unknown', 'missing'),
            groupedStart('grouped', group),
            responseEnded('ToolUse'),
          )
        }

        return calls.length === 2
          ? Stream.make(
              toolCall('wait_thread', 'join', {
                request: receipt(completed(request, 'grouped')).request,
              }),
              responseEnded('ToolUse'),
            )
          : Stream.make(assistantText('Done.'), responseEnded())
      }

      const provider = scriptedProvider(Array.from({ length: 4 }, () => route))
      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({
        id: source,
        inputId: InputId.make('start'),
        text: 'Create a thread in the Client group.',
      })

      const history = yield* pollUntil(store.read(source), (events) =>
        events.some((event) => event._tag === 'RunEnded'),
      )

      const [, replies] = calls

      if (!replies) {
        return yield* Effect.die('Missing tool replies')
      }

      const { thread } = receipt(completed(replies, 'grouped'))

      expect(resultOf(replies, 'unknown')?.outcome).toMatchObject({ _tag: 'Failed' })

      expect(
        history.flatMap((event) => (event._tag === 'ThreadRequested' ? [event.target] : [])),
      ).toEqual([thread])

      expect((yield* policy.get(project)).groups).toEqual([
        { id: group, name: 'Client', threads: [peer, thread].toSorted() },
      ])
    }),
  ))

test('a rejected start returns a failed receipt without placing or running a new thread', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, policy, project } = yield* projectPair

      const provider = scriptedProvider([
        () =>
          Stream.make(
            toolCall('start_thread', 'start', {
              title: 'Rejected',
              task: 'Test',
              checkout: 'current',
              model: 'missing',
            }),
            responseEnded('ToolUse'),
          ),
        (request) =>
          Stream.make(
            toolCall('wait_thread', 'join', {
              request: receipt(completed(request, 'start')).request,
            }),
            responseEnded('ToolUse'),
          ),
        stop,
      ])

      const { execution, store, catalog } = yield* requestServer(database, directory, provider)

      yield* execution.submit({
        id: source,
        inputId: InputId.make('start'),
        text: 'Create a thread.',
      })

      yield* pollUntil(store.read(source), (history) =>
        history.some((event) => event._tag === 'RunEnded'),
      )

      const { thread } = receipt(completed(provider.requestAt(1), 'start'))

      expect(completed(provider.requestAt(2), 'join')).toContain('"status":"failed"')
      expect(yield* catalog.find(thread)).toMatchObject({ _tag: 'None' })
      expect((yield* policy.get(project)).groups).toEqual([])
    }),
  ))
