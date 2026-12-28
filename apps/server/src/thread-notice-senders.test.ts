import { expect, test } from 'bun:test'

import { noticeLimits } from '@harness/agent-loop/coordination-tools'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { executeCoordination } from '@harness/agent-loop/thread-coordination'
import { InputId, NoticeId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'

import {
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  appendEvents,
  createThread,
  pollUntil,
  reply,
  resultOf,
  run,
  startedInput,
  tagged,
} from './scenario.test-utils.ts'
import { makeNoticeSender } from './thread-notices.ts'
import { projectPair, requestServer, setCollaboration } from './thread-requests.fixture.ts'

const runId = RunId.make('sending')

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      threads: Schema.Array(
        Schema.Struct({
          thread: ThreadId,
          status: Schema.String,
          reason: Schema.optionalKey(Schema.String),
        }),
      ),
      note: Schema.String,
    }),
  ),
)

const statuses = (content: string) => decode(content).threads.map(({ status }) => status)

const call = (id: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make('response'),
  item: { _tag: 'ToolCall', toolCallId: ToolCallId.make(id), name: 'send_notice', arguments: {} },
})

const requested = (source: ThreadId): ReadonlyArray<ThreadEventData> => {
  const [queued, accepted] = startedInput(InputId.make('incoming'), runId)

  return queued._tag === 'InputQueued'
    ? [
        {
          ...queued,
          delivery: 'FollowUp',
          origin: { thread: source, request: InputId.make('incoming'), kind: 'Request' },
        },
        accepted,
      ]
    : []
}

test('one call reports each thread, saves only for those that may read it and repeats nothing', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, policy } = yield* projectPair
      const archived = yield* createThread(database, directory + '/project')
      const foreign = yield* createThread(database, directory)
      const missing = ThreadId.make('missing')
      const helper = ThreadId.make('worker')
      const provider = scriptedProvider([])
      const { execution, store, catalog } = yield* requestServer(database, directory, provider)

      yield* catalog.archives.archive(archived, 5)

      yield* catalog.prepareWorker(helper, target)

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('first'), runId),
        call('tell'),
      ])

      const send = makeNoticeSender(store, policy, execution)
      const identity = { threadId: source, runId, toolCallId: ToolCallId.make('tell') }

      const args = {
        threads: [target, archived, foreign, missing, helper, source, target],
        text: 'Hold the heavy tests.',
      }

      const first = yield* send(identity, args)

      expect(statuses(first)).toEqual([
        'queued',
        'archived',
        'unavailable',
        'unavailable',
        'unavailable',
        'unavailable',
      ])

      expect(decode(first).note).toStartWith('Queued means saved, not read.')
      expect(yield* send(identity, args)).toBe(first)

      expect(yield* store.read(target)).toMatchObject([
        { _tag: 'ThreadNoticeQueued', source, text: 'Hold the heavy tests.' },
      ])

      for (const other of [archived, foreign, helper]) {
        expect(yield* store.read(other)).toEqual([])
      }
    }),
  ))

test('a busy thread fails alone after a bounded retry', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, policy, project } = yield* projectPair
      const other = yield* createThread(database, project)
      const { store } = yield* requestServer(database, directory, scriptedProvider([]))
      const attempts: Array<ThreadId> = []

      const send = makeNoticeSender(store, policy, {
        queueNotice: (id) =>
          Effect.suspend(() => {
            attempts.push(id)

            return id === target
              ? Effect.fail(new WorkspaceError({ reason: 'Busy' }))
              : Effect.succeed('queued' as const)
          }),
      })

      const content = yield* send(
        { threadId: source, runId, toolCallId: ToolCallId.make('tell') },
        { threads: [target, other], text: 'Hold.' },
      )

      expect(decode(content).threads).toEqual([
        {
          thread: target,
          status: 'failed',
          reason: 'Harness could not save the notice. Send it again to this thread only.',
        },
        { thread: other, status: 'queued' },
      ])

      expect(attempts.filter((id) => id === target)).toHaveLength(6)
      expect(attempts.filter((id) => id === other)).toHaveLength(1)
    }),
  ))

test('a notice is refused when collaboration turns off after the recipient was checked', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, policy } = yield* projectPair
      const { execution, store } = yield* requestServer(database, directory, scriptedProvider([]))
      const receipts: Array<string> = []

      const send = makeNoticeSender(store, policy, {
        queueNotice: (...notice) =>
          setCollaboration(database, false).pipe(
            Effect.andThen(execution.queueNotice(...notice)),
            Effect.tap((receipt) => Effect.sync(() => receipts.push(receipt))),
          ),
      })

      const content = yield* send(
        { threadId: source, runId, toolCallId: ToolCallId.make('tell') },
        { threads: [target], text: 'Hold.' },
      )

      expect(statuses(content)).toEqual(['unavailable'])
      expect(receipts).toEqual(['refused'])
      expect(yield* store.read(target)).toEqual([])
    }),
  ))

test('a thread with a full backlog says so, is tried once and still confirms a saved notice', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, policy } = yield* projectPair
      const provider = scriptedProvider([])
      const { execution, store } = yield* requestServer(database, directory, provider)
      const attempts: Array<ThreadId> = []

      const send = makeNoticeSender(store, policy, {
        queueNotice: (...notice) => {
          attempts.push(notice[0])

          return execution.queueNotice(...notice)
        },
      })

      const attempt = (id: string) =>
        send(
          { threadId: source, runId, toolCallId: ToolCallId.make(id) },
          { threads: [target], text: 'Hold.' },
        )

      expect(statuses(yield* attempt('first'))).toEqual(['queued'])

      yield* appendEvents(
        database,
        target,
        Array.from({ length: 31 }, (_, index) => ({
          _tag: 'ThreadNoticeQueued' as const,
          notice: NoticeId.make(`earlier-${index}`),
          source,
          text: 'Hold.',
        })),
      )

      expect(decode(yield* attempt('over')).threads).toEqual([
        { thread: target, status: 'full', reason: expect.stringContaining('Nothing was saved.') },
      ])

      expect(statuses(yield* attempt('first'))).toEqual(['queued'])
      expect(attempts).toHaveLength(3)
      expect(tagged(yield* store.read(target), 'ThreadNoticeQueued')).toHaveLength(32)
    }),
  ))

test('a call over a limit is refused with the way out and saves nothing', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, policy } = yield* projectPair
      const provider = scriptedProvider([])
      const { execution, store } = yield* requestServer(database, directory, provider)
      const send = makeNoticeSender(store, policy, execution)
      const calls = Array.from({ length: noticeLimits.calls + 1 }, (_, index) => `call-${index}`)

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('first'), runId),
        ...calls.slice(0, 5).map(call),
        {
          _tag: 'HistoryCompacted',
          runId,
          reason: 'Trigger',
          firstKept: 8,
          summary: 'Notices were sent.',
          dropped: 0,
          excerpts: [],
        },
        ...calls.slice(5).map(call),
      ])

      const attempt = (id: string, threads: ReadonlyArray<string>, text: string) =>
        send({ threadId: source, runId, toolCallId: ToolCallId.make(id) }, { threads, text })

      const refused = (id: string, threads: ReadonlyArray<string>, text: string) =>
        Effect.map(Effect.flip(attempt(id, threads, text)), (error) =>
          'message' in error ? error.message : '',
        )

      const crowd = Array.from({ length: 33 }, (_, index) => `thread-${index}`)

      expect(yield* refused('call-0', crowd, 'Hold.')).toContain('Split a longer list')
      expect(yield* refused('call-0', [], 'Hold.')).toContain('Pass 1 to 32 threads')
      expect(yield* refused('call-0', [target], 'x'.repeat(2001))).toContain('1 to 2000 characters')
      expect(yield* refused('call-0', [target], '\u0001'.repeat(400))).toContain('1 to 2000')
      expect(yield* refused('call-8', [target], 'Hold.')).toContain('already used its 8 notice')
      expect(yield* store.read(target)).toEqual([])
      expect(statuses(yield* attempt('call-7', [target], 'Hold.'))).toEqual(['queued'])
    }),
  ))

test('the server refuses every other thread tool to a requested run and all of them to a worker', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const provider = scriptedProvider([])

      const { coordination, store, catalog } = yield* requestServer(database, directory, provider)

      const worker = ThreadId.make('worker')

      yield* catalog.prepareWorker(worker, source)

      yield* appendEvents(database, source, requested(target))

      yield* appendEvents(database, worker, startedInput(InputId.make('task'), runId))

      const attempt = (threadId: ThreadId, name: string, args: Schema.Json) =>
        executeCoordination(
          coordination,
          { threadId, runId, toolCallId: ToolCallId.make(name) },
          name,
          args,
        ).pipe(
          Effect.map(() => 'allowed'),
          Effect.orElseSucceed(() => 'refused'),
        )

      const tools: ReadonlyArray<readonly [string, Schema.Json, string]> = [
        ['message_thread', { thread: target, text: 'Go' }, 'refused'],
        ['start_thread', { title: 'New', task: 'Go', checkout: 'current' }, 'refused'],
        ['cancel_thread_request', { request: 'incoming' }, 'refused'],
        ['organize_thread', { thread: target, action: 'pin' }, 'refused'],
        ['group_threads', { action: 'create', threads: [target], name: 'All' }, 'refused'],
        ['threads', {}, 'allowed'],
        ['thread_status', { threads: [target] }, 'allowed'],
        ['send_notice', { threads: [target], text: 'Hold.' }, 'allowed'],
      ]

      for (const [name, args, expected] of tools) {
        expect([name, yield* attempt(source, name, args)]).toEqual([name, expected])
        expect([name, yield* attempt(worker, name, args)]).toEqual([name, 'refused'])
      }

      expect(tagged(yield* store.read(source), 'ThreadRequested')).toEqual([])
      expect(tagged(yield* store.read(target), 'ThreadNoticeQueued')).toHaveLength(1)
    }),
  ))

test('eight notices open no request and leave room for one', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const ids = Array.from({ length: 8 }, (_, index) => `tell-${index}`)
      const turns: Array<ModelRequest> = []

      const provider = scriptedProvider(
        Array.from({ length: 6 }, () => (request: ModelRequest) => {
          if (request.threadId === target) {
            return reply('Checked.')()
          }

          turns.push(request)

          return turns.length === 1
            ? Stream.make(
                ...ids.map((id) => toolCall('send_notice', id, { threads: [target], text: id })),
                toolCall('message_thread', 'ask', { thread: target, text: 'Check it.' }),
                responseEnded('ToolUse'),
              )
            : reply('Noted.')()
        }),
      )

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Coordinate.' })

      const events = yield* pollUntil(
        store.read(source),
        (history) =>
          tagged(history, 'ThreadRequestClosed').length === 1 &&
          tagged(history, 'RunEnded').length > 0,
      )

      expect(tagged(events, 'ThreadRequested')).toHaveLength(1)

      expect(turns[1] && resultOf(turns[1], 'ask')).toMatchObject({
        outcome: { _tag: 'Completed' },
      })

      expect(tagged(yield* store.read(target), 'ThreadNoticeQueued')).toHaveLength(8)
    }),
  ))
