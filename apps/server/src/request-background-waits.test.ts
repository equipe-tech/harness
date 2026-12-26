import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { savedWaits } from '@harness/agent-loop/background-waits'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, FileSystem, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  exec,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { observeRequest } from './request-progress.ts'
import { pollUntil, reply, resultOf, run, tagged } from './scenario.test-utils.ts'
import { projectPair, requestServer } from './thread-requests.fixture.ts'

type Turn = (request: ModelRequest) => Stream.Stream<ProviderEvent>

const script =
  (id: string, code: string): Turn =>
  () =>
    Stream.make<ReadonlyArray<ProviderEvent>>(exec(id, code), responseEnded('ToolUse'))

const tool =
  (name: string, args: Record<string, string | boolean>): Turn =>
  () =>
    Stream.make<ReadonlyArray<ProviderEvent>>(toolCall(name, name, args), responseEnded('ToolUse'))

const start = (name: string, file: string) =>
  `await tools.background_command({ action: "start", name: "${name}", command: "until test -e ${file}; do sleep 0.02; done", completion: "resume" })`

const send = (target: ThreadId) =>
  tool('message_thread', { thread: target, text: 'Ship it.', notify: true })

const receipt = Schema.decodeUnknownSync(
  Schema.Struct({
    content: Schema.fromJsonString(Schema.Struct({ request: Schema.NonEmptyString })),
  }),
)

const withReceipt =
  (name: string): Turn =>
  (request) =>
    tool(name, {
      request: receipt(resultOf(request, 'message_thread')?.outcome).content.request,
    })(request)

const conversation = (source: ThreadId, sender: ReadonlyArray<Turn>, peer: ReadonlyArray<Turn>) => {
  const turns = { sender: [...sender], peer: [...peer] }

  return scriptedProvider(
    Array.from({ length: 24 }, () => (request: ModelRequest) => {
      const next = (request.threadId === source ? turns.sender : turns.peer).shift()

      return next ? next(request) : reply('Unexpected turn.')()
    }),
  )
}

const waitingPeer = Effect.fnUntraced(function* (
  peer: ReadonlyArray<Turn>,
  sender: ReadonlyArray<Turn> = [],
) {
  const fs = yield* FileSystem.FileSystem
  const { database, directory, project, source, target } = yield* projectPair
  const provider = conversation(source, [send(target), reply('Sent.'), ...sender], peer)

  const { execution, store, catalog } = yield* requestServer(database, directory, provider)

  yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Ship.' })

  const held = yield* pollUntil(store.read(source), (events) =>
    tagged(events, 'ThreadRequestProgress').some(({ waitingFor }) => waitingFor !== undefined),
  )

  const closed = Effect.map(
    pollUntil(
      store.read(source),
      (events) => tagged(events, 'ThreadRequestClosed').length > 0 && !execution.agentBusy(source),
    ),
    (events) => tagged(events, 'ThreadRequestClosed'),
  )

  return {
    source,
    target,
    provider,
    execution,
    store,
    catalog,
    closed,
    request: tagged(held, 'ThreadRequested')[0]?.request ?? InputId.make('missing'),
    touch: (file: string) => fs.writeFileString(join(project, file), ''),
  }
})

const waits = [script('tests', start('Tests', 'tests')), reply('Waiting for the tests.')]

test('delivers the last answer once after the recipient ends two runs only to wait', () =>
  run(
    Effect.gen(function* () {
      const { execution, store, source, target, touch, closed } = yield* waitingPeer(
        [
          ...waits,
          script('deploy', start('Deploy', 'deploy')),
          reply('Waiting for the deploy.'),
          reply('Shipped.'),
        ],
        [reply('Noted.')],
      )

      yield* touch('tests')

      yield* pollUntil(store.read(target), (events) => tagged(events, 'RunEnded').length === 2)

      yield* touch('deploy')

      expect(yield* closed).toMatchObject([
        {
          status: 'completed',
          answer: 'Shipped.',
          targetRun: tagged(yield* store.read(target), 'RunEnded')[2]?.runId,
        },
      ])

      const history = yield* pollUntil(
        store.read(source),
        (events) => tagged(events, 'RunEnded').length === 2 && !execution.agentBusy(source),
      )

      expect(
        tagged(history, 'ThreadRequestProgress').flatMap(({ waitingFor }) => waitingFor ?? []),
      ).toEqual(['Tests', 'Deploy'])

      expect(tagged(history, 'InputQueued')).toMatchObject([
        { text: 'Ship.' },
        { origin: { kind: 'Outcome' }, text: expect.stringContaining('Shipped.') },
      ])
    }),
  ))

test('a parked wait returns the answer that follows the background wait', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { database, directory, project, source, target } = yield* projectPair

      const provider = conversation(
        source,
        [send(target), withReceipt('wait_thread'), reply('Done.')],
        [...waits, reply('Shipped.')],
      )

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Ship.' })

      const held = yield* pollUntil(store.read(source), (events) =>
        tagged(events, 'ThreadRequestProgress').some(({ waitingFor }) => waitingFor !== undefined),
      )

      expect(tagged(held, 'ToolCallFinished').map(({ toolCallId }) => String(toolCallId))).toEqual([
        'message_thread',
      ])

      yield* fs.writeFileString(join(project, 'tests'), '')

      const history = yield* pollUntil(
        store.read(source),
        (events) => tagged(events, 'RunEnded').length === 1 && !execution.agentBusy(source),
      )

      expect(tagged(history, 'ToolCallFinished').at(-1)).toMatchObject({
        toolCallId: 'wait_thread',
        outcome: { content: expect.stringContaining('"answer":"Shipped."') },
      })

      expect(tagged(history, 'InputQueued')).toHaveLength(1)
    }),
  ))

test('closes as cancelled without an answer when the user stops the awaited command', () =>
  run(
    Effect.gen(function* () {
      const { execution, provider, target, closed } = yield* waitingPeer(waits, [reply('Noted.')])
      const [command] = execution.background?.list(target) ?? []

      execution.background?.stop(target, command?.id ?? 0)

      const [outcome, ...others] = yield* closed

      expect(others).toEqual([])
      expect(outcome).toMatchObject({ status: 'cancelled' })
      expect(outcome).not.toHaveProperty('answer')
      expect(provider.requests.filter(({ threadId }) => threadId === target)).toHaveLength(2)
    }),
  ))

test('closes as cancelled when the user cancels the awaited watch', () =>
  run(
    Effect.gen(function* () {
      const { execution, target, closed } = yield* waitingPeer(
        [
          script(
            'watch',
            'await tools.watch({ action: "start", kind: "check", name: "Release", command: "exit 1", timeout: 600 })',
          ),
          reply('Waiting for the release.'),
        ],
        [reply('Noted.')],
      )

      const [watch] = execution.watches?.list(target) ?? []

      yield* execution.watches?.cancel(target, watch?.id ?? 0) ?? Effect.void

      expect(yield* closed).toMatchObject([{ status: 'cancelled' }])
    }),
  ))

test('closes as unavailable when the waiting recipient is archived', () =>
  run(
    Effect.gen(function* () {
      const { catalog, execution, target, closed } = yield* waitingPeer(waits)

      yield* catalog.archives.archive(target, 5)

      execution.changes.publish(target, 'Durable')

      expect(yield* closed).toMatchObject([{ status: 'unavailable' }])
    }),
  ))

test('a user message during the wait takes the request over and keeps its answer private', () =>
  run(
    Effect.gen(function* () {
      const { execution, store, target, touch, closed } = yield* waitingPeer(
        [...waits, reply('Private answer.'), reply('Tests passed.')],
        [reply('Noted.')],
      )

      yield* execution.submit({ id: target, inputId: InputId.make('user'), text: 'How is it?' })

      const [outcome] = yield* closed

      expect(outcome).toMatchObject({ status: 'taken_over' })
      expect(outcome).not.toHaveProperty('answer')

      yield* touch('tests')

      yield* pollUntil(store.read(target), (events) => tagged(events, 'RunEnded').length === 3)

      expect(yield* closed).toEqual([expect.objectContaining({ status: 'taken_over' })])
    }),
  ))

test('the sender cancels a waiting request, which stops its command and never continues it', () =>
  run(
    Effect.gen(function* () {
      const { execution, store, provider, source, target, request, closed } = yield* waitingPeer(
        waits,
        [withReceipt('cancel_thread_request'), reply('Cancelled.'), reply('Noted.')],
      )

      yield* execution.submit({ id: source, inputId: InputId.make('stop'), text: 'Never mind.' })

      expect(yield* closed).toMatchObject([{ request, status: 'cancelled' }])

      expect(tagged(yield* store.read(source), 'ToolCallFinished').at(-1)?.outcome).toMatchObject({
        content: expect.stringContaining('"status":"cancelled"'),
      })

      expect(yield* store.backgroundWaits(target)).toEqual([])

      yield* pollUntil(
        store.read(target),
        (events) => tagged(events, 'CommandSessionClosed').length > 0,
      )

      expect(execution.background?.list(target)).toMatchObject([{ status: 'stopped' }])
      expect(tagged(yield* store.read(target), 'InputQueued')).toHaveLength(1)
      expect(provider.requests.filter(({ threadId }) => threadId === target)).toHaveLength(2)
    }),
  ))

test('a run that stops its own command before it ends still returns its answer', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair

      const provider = conversation(
        source,
        [send(target), reply('Sent.'), reply('Noted.')],
        [
          script(
            'stop',
            `const { id } = ${start('Tests', 'never')}
            await tools.background_command({ action: "stop", id })`,
          ),
          reply('Shipped without the tests.'),
        ],
      )

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Ship.' })

      const history = yield* pollUntil(
        store.read(source),
        (events) => tagged(events, 'ThreadRequestClosed').length > 0,
      )

      expect(tagged(history, 'ThreadRequestClosed')).toMatchObject([
        { status: 'completed', answer: 'Shipped without the tests.' },
      ])
    }),
  ))

const request = InputId.make('sent')
const bound = RunId.make('bound')
const command = 900_001

const input = { delivery: 'FollowUp', mentions: [], attachments: [], text: '' } as const

const asked = (target: ThreadId): ThreadEventData => ({
  _tag: 'ThreadRequested',
  request,
  target,
  runId: RunId.make('sending'),
  toolCallId: ToolCallId.make('ask'),
  text: '',
  notify: true,
})

const heldRun = (source: ThreadId): ReadonlyArray<ThreadEventData> => [
  {
    ...input,
    _tag: 'InputQueued',
    inputId: request,
    origin: { thread: source, request, kind: 'Request' },
  },
  { _tag: 'InputAccepted', inputId: request, runId: bound },
  {
    _tag: 'CommandSessionOpened',
    runId: bound,
    sessionId: command,
    background: {
      id: command,
      name: 'Deploy',
      command: 'true',
      completion: 'resume',
      status: 'running',
      startedAt: 1,
      lastLine: '',
    },
  },
  { _tag: 'RunEnded', runId: bound, waits: [{ id: command, runId: bound }] },
]

const followUp = InputId.make('follow-up')
const continued = RunId.make('continued')

const continuation: ReadonlyArray<ThreadEventData> = [
  {
    ...input,
    _tag: 'InputQueued',
    inputId: followUp,
    continuation: true,
    background: [{ id: command, status: 'completed' }],
  },
  { _tag: 'InputAccepted', inputId: followUp, runId: continued },
]

const otherRequest = InputId.make('other')
const otherRun = RunId.make('other-run')

const cancelledLater: ReadonlyArray<ThreadEventData> = [
  {
    ...input,
    _tag: 'InputQueued',
    inputId: otherRequest,
    origin: { thread: ThreadId.make('peer'), request: otherRequest, kind: 'Request' },
  },
  { _tag: 'InputAccepted', inputId: otherRequest, runId: otherRun },
  { _tag: 'RunCancelled', runId: otherRun },
]

const restarted = Effect.fnUntraced(function* (
  saved: ReadonlyArray<ThreadEventData>,
  peer: ReadonlyArray<Turn>,
  forget = false,
) {
  const { database, directory, source, target } = yield* projectPair

  yield* Effect.gen(function* () {
    const store = yield* ThreadStore

    yield* store.append(source, asked(target))

    yield* store.appendBatch(target, [...heldRun(source), ...saved])

    if (forget) {
      yield* savedWaits(yield* SqlClient.SqlClient).release(target, [command])
    }
  }).pipe(Effect.provide([ThreadStore.sqlite(database), threadDatabaseWriter(database)]))

  const provider = conversation(source, [reply('Noted.')], peer)

  const serveOnce = Effect.scoped(
    Effect.gen(function* () {
      const { execution, store } = yield* requestServer(database, directory, provider)

      const history = yield* pollUntil(
        store.read(source),
        (events) => tagged(events, 'RunEnded').length === 1 && !execution.agentBusy(source),
      )

      return { history, peer: yield* store.read(target) }
    }),
  )

  yield* serveOnce

  return { ...(yield* serveOnce), provider }
})

test.each([
  {
    name: 'continues a request whose command was lost with the server',
    saved: [],
    forget: false,
    outcome: { status: 'completed', answer: 'Shipped.' },
    turns: 2,
  },
  {
    name: 'resumes the continuation that was already running',
    saved: continuation,
    forget: false,
    outcome: { status: 'completed', answer: 'Shipped.', targetRun: continued },
    turns: 2,
  },
  {
    name: 'closes a request whose wait disappeared while the server was down',
    saved: [],
    forget: true,
    outcome: { status: 'cancelled', targetRun: bound },
    turns: 1,
  },
  {
    name: 'closes a request whose wait ends after a later run of another sender was cancelled',
    saved: cancelledLater,
    forget: false,
    outcome: { status: 'cancelled', targetRun: bound },
    turns: 1,
  },
])('a restart $name and delivers one outcome', ({ saved, forget, outcome, turns }) =>
  run(
    Effect.gen(function* () {
      const { history, peer, provider } = yield* restarted(saved, [reply('Shipped.')], forget)

      expect(tagged(history, 'ThreadRequestClosed')).toMatchObject([outcome])
      expect(tagged(history, 'InputQueued')).toHaveLength(1)
      expect(tagged(peer, 'RunEnded')).toHaveLength(turns)
      expect(provider.requests).toHaveLength(turns)
    }),
  ),
)

test('rereads the history before it calls a wait lost, because its continuation may have started', () =>
  run(
    Effect.gen(function* () {
      const { database, source, target } = yield* projectPair

      yield* Effect.gen(function* () {
        const store = yield* ThreadStore

        yield* store.appendBatch(target, heldRun(source))

        const racing = {
          ...store,
          backgroundWaits: (id: ThreadId) =>
            store
              .appendBatch(id, continuation)
              .pipe(Effect.andThen(store.backgroundWaits(id)), Effect.orDie),
        }

        expect((yield* observeRequest(racing, target, request)).state).toMatchObject({
          _tag: 'Running',
          runId: continued,
        })
      }).pipe(Effect.provide(ThreadStore.sqlite(database)))
    }),
  ))
