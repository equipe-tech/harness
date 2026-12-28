import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type {
  ThreadDetail,
  ThreadFrame,
  ThreadPart,
  ThreadSummary,
  Workspace,
} from '@harness/contracts/workspace-rpc'
import { WireWorkspace } from '@harness/contracts/workspace-sync'
import { Deferred, Effect, Fiber, Layer, Logger, Queue, Redacted, Schema, Stream } from 'effect'
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpServerRequest,
} from 'effect/http'
import type { HttpClientError } from 'effect/http'
import { RpcSerialization } from 'effect/rpc'
import { Socket } from 'effect/socket'
import { TestClock } from 'effect/testing'

import {
  interruptibleWatch,
  requestProtocol,
  workspaceProtocol,
} from '../../workspace-rpc.test-utils.ts'
import { applyThreadFrame } from './thread-frames.ts'
import { workspaceRecovered, workspaceRecoveryReports } from './workspace-recovery.ts'
import {
  ThreadWatch,
  workspaceSocketProtocol,
  WorkspaceWatch,
  workspaceWatches,
} from './WorkspaceClient.ts'
import type { WatchedWorkspace } from './WorkspaceClient.ts'

const row: ThreadSummary = {
  id: ThreadId.make('frame-thread'),
  project: '/work',
  projectName: 'work',
  title: 'Thread',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
}

const thread: ThreadDetail = {
  ...row,
  sequence: 1,
  runStartedAt: null,
  timeline: [],
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
}

test('a streaming frame replaces the text after its UTF-16 offset without duplicating a replay', () => {
  const held = applyThreadFrame(undefined, {
    _tag: 'Detail',
    thread: { ...thread, streaming: '🌱 old' },
  })

  const frame: ThreadFrame = { _tag: 'Streaming', from: 2, text: ' new' }
  const updated = applyThreadFrame(held, frame)

  expect(updated).toEqual({ ...thread, streaming: '🌱 new' })
  expect(applyThreadFrame(updated, frame)).toEqual({ ...thread, streaming: '🌱 new' })
})

test('a detail replaces the entire previous thread and a streaming frame can clear the text', () => {
  const held = { ...thread, streaming: 'old' }
  const replacement = { ...thread, sequence: 2 }

  expect(applyThreadFrame(held, { _tag: 'Detail', thread: replacement })).toEqual(replacement)
  expect(applyThreadFrame(held, { _tag: 'Streaming', from: 0, text: '' })).toEqual(thread)
})

test('the authenticated watch opts into read metadata and keeps the timeline across status changes', async () => {
  const done: ThreadDetail = {
    ...thread,
    status: 'Done',
    timeline: [{ _tag: 'Message', sequence: 1, role: 'Assistant', text: 'Saved', sentAt: null }],
  }

  const protocol = requestProtocol((request, write) => {
    if (request.tag !== 'WatchThread') {
      return Effect.void
    }

    const headers = Object.fromEntries(request.headers)

    expect(headers.authorization).toBe('Bearer fixture')
    expect(headers['x-harness-thread-metadata']).toBe('1')
    expect(headers['x-harness-thread-failure-read']).toBe('1')
    expect(headers['x-harness-thread-patch']).toBe('1')
    expect(headers['x-harness-thread-parts']).toBe('1')
    expect(headers['x-harness-thread-requests']).toBe('1')
    expect(headers['x-harness-thread-notices']).toBe('1')

    return write({
      _tag: 'Chunk',
      requestId: request.id,
      values: [
        { _tag: 'Detail', thread: done },
        { _tag: 'Metadata', id: thread.id, sequence: 1, status: 'Idle' },
        { _tag: 'Metadata', id: thread.id, sequence: 1, status: 'Done' },
      ],
    })
  })

  const received = await ThreadWatch.use((watch) =>
    watch(thread.id).pipe(Stream.take(3), Stream.runCollect),
  ).pipe(
    Effect.provide(
      workspaceWatches(protocol, { token: () => Redacted.make('fixture'), lock: () => undefined }),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(received).toEqual([done, { ...done, status: 'Idle' }, done])
  expect(received[1]?.timeline).toBe(received[0]?.timeline)
})

const afterWatchRetry = <A, E>(pull: Effect.Effect<A, E>, publish: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('400 millis')

    yield* publish

    return yield* Fiber.join(next)
  })

test('a healthy list update separates a detail-only recovery from a later outage', async () => {
  await Effect.gen(function* () {
    const rows = yield* Queue.unbounded<Workspace | null>()
    const frames = yield* Queue.unbounded<ThreadDetail | ThreadFrame | null>()
    const workspace = { threads: [row], preview: false }
    const protocol = workspaceProtocol(interruptibleWatch(rows), () => interruptibleWatch(frames))
    const watches = workspaceWatches(protocol, { token: () => undefined, lock: () => undefined })

    yield* Effect.gen(function* () {
      const watchThread = yield* ThreadWatch
      const list = yield* Stream.toPull(yield* WorkspaceWatch)
      const detail = yield* Stream.toPull(watchThread(thread.id))

      yield* Queue.offer(rows, workspace)

      yield* list

      yield* Queue.offer(frames, { ...thread, sequence: 8 })

      yield* detail

      yield* Queue.offer(frames, null)

      const [restored] = yield* afterWatchRetry(detail, Queue.offer(frames, thread))

      expect(restored.sequence).toBe(1)

      yield* Queue.offer(frames, { ...thread, sequence: 0 })

      yield* Queue.offer(frames, { _tag: 'Streaming', from: 0, text: 'Live' })

      expect(yield* detail).toEqual([{ ...restored, streaming: 'Live' }])

      yield* Queue.offer(rows, { threads: [], preview: false })

      yield* list

      yield* Queue.offer(rows, null)

      yield* list

      const [recovered] = yield* afterWatchRetry(list, Queue.offer(rows, workspace))

      expect(recovered.reconnectGeneration).not.toBe(restored.reconnectGeneration)

      yield* Queue.offer(frames, null)

      expect(yield* detail).toEqual([{ ...thread, streaming: 'Live' }])

      const [fresh] = yield* afterWatchRetry(detail, Queue.offer(frames, thread))

      expect(fresh.reconnectGeneration).toBe(recovered.reconnectGeneration)
    }).pipe(Effect.provide(watches))
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('a patch that commits the streamed text replaces the draft with the saved message', () => {
  const { timeline: _, ...next } = { ...thread, sequence: 2 }

  const saved = {
    _tag: 'Message',
    sequence: 2,
    role: 'Assistant',
    text: 'Hello',
    sentAt: null,
  } as const

  const streamed = applyThreadFrame(thread, { _tag: 'Streaming', from: 0, text: 'Hello' })

  const committed = applyThreadFrame(streamed, {
    _tag: 'Patch',
    from: 1,
    thread: next,
    timeline: [{ _tag: 'Entries', at: 0, remove: 0, insert: [saved] }],
  })

  expect(streamed?.streaming).toBe('Hello')
  expect(committed).toEqual({ ...thread, sequence: 2, timeline: [saved] })
})

test('a patch keeps the held worker profiles until it carries new ones', () => {
  const profiles = [{ id: ThreadId.make('reviewer'), name: 'reviewer' }]
  const { timeline: _, ...next } = { ...thread, sequence: 2 }
  const frame: ThreadFrame = { _tag: 'Patch', from: 1, thread: next, timeline: [] }
  const held = { ...thread, workerProfiles: profiles }

  expect(applyThreadFrame(held, frame)?.workerProfiles).toEqual(profiles)
  expect(applyThreadFrame(held, { ...frame, workerProfiles: [] })?.workerProfiles).toEqual([])
})

test('a patch from another base reconnects and shows the fresh detail instead of a broken timeline', async () => {
  const reply = {
    _tag: 'Message',
    sequence: 2,
    role: 'Assistant',
    text: 'Saved',
    sentAt: null,
  } as const

  const { timeline: _, ...next } = { ...thread, sequence: 2 }

  const patch = (from: number): ThreadFrame => ({
    _tag: 'Patch',
    from,
    thread: next,
    timeline: [{ _tag: 'Entries', at: 0, remove: 0, insert: [reply] }],
  })

  await Effect.gen(function* () {
    const rows = yield* Queue.unbounded<Workspace | null>()
    const frames = yield* Queue.unbounded<ThreadDetail | ThreadFrame | null>()
    const protocol = workspaceProtocol(interruptibleWatch(rows), () => interruptibleWatch(frames))
    const watches = workspaceWatches(protocol, { token: () => undefined, lock: () => undefined })

    yield* Effect.gen(function* () {
      const detail = yield* Stream.toPull((yield* ThreadWatch)(thread.id))

      yield* Queue.offer(frames, thread)

      yield* detail

      yield* Queue.offer(frames, patch(1))

      expect(yield* detail).toEqual([{ ...next, timeline: [reply] }])

      yield* Queue.offer(frames, patch(1))

      const fresh = { ...thread, sequence: 3, timeline: [reply] }
      const [restored] = yield* afterWatchRetry(detail, Queue.offer(frames, fresh))

      expect(restored).toMatchObject(fresh)
    }).pipe(Effect.provide(watches))
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('a replacement in parts publishes only the joined thread and a cut part reconnects', async () => {
  const replacement = { ...thread, sequence: 4, title: 'Résumé 🧪' }
  const text = JSON.stringify(replacement)
  const middle = text.indexOf('🧪') + 1
  const latest = { _tag: 'Latest', thread: { ...replacement, timeline: [] } } as const
  const start = { _tag: 'Part', text: text.slice(0, middle), last: false } as const
  const end = { _tag: 'Part', text: text.slice(middle), last: true } as const

  await Effect.gen(function* () {
    const frames = yield* Queue.unbounded<ThreadDetail | ThreadFrame | ThreadPart | null>()
    const protocol = workspaceProtocol(Stream.never, () => interruptibleWatch(frames))
    const watches = workspaceWatches(protocol, { token: () => undefined, lock: () => undefined })

    yield* Effect.gen(function* () {
      const detail = yield* Stream.toPull((yield* ThreadWatch)(thread.id))

      yield* Queue.offer(frames, thread)

      expect(yield* detail).toMatchObject([thread])

      yield* Queue.offerAll(frames, [latest, start, end])

      expect(yield* detail).toMatchObject([replacement])

      yield* Queue.offer(frames, end)

      const next = { ...thread, sequence: 5 }

      expect(yield* afterWatchRetry(detail, Queue.offer(frames, next))).toMatchObject([next])
    }).pipe(Effect.provide(watches))
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('a retry that starts with a part discards the unfinished text of the earlier attempt', async () => {
  const replacement = { ...thread, sequence: 4, title: 'Resent' }
  const text = JSON.stringify(replacement)
  const abandoned = { _tag: 'Part', text: '{"title":"abandoned', last: false } as const
  const start = { _tag: 'Part', text: text.slice(0, 20), last: false } as const
  const end = { _tag: 'Part', text: text.slice(20), last: true } as const

  await Effect.gen(function* () {
    const frames = yield* Queue.unbounded<ThreadPart | null>()
    const protocol = workspaceProtocol(Stream.never, () => interruptibleWatch(frames))
    const watches = workspaceWatches(protocol, { token: () => undefined, lock: () => undefined })

    yield* Effect.gen(function* () {
      const detail = yield* Stream.toPull((yield* ThreadWatch)(thread.id))

      yield* Queue.offerAll(frames, [abandoned, null])

      const resend = Effect.as(Queue.offerAll(frames, [start, end]), true)

      expect(yield* afterWatchRetry(detail, resend)).toMatchObject([replacement])
    }).pipe(Effect.provide(watches))
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('metadata cannot replace a different thread, newer detail or active run', () => {
  const frame: ThreadFrame = { _tag: 'Metadata', id: thread.id, sequence: 1, status: 'Idle' }
  const other: ThreadDetail = { ...thread, id: ThreadId.make('other'), status: 'Done' }
  const newer: ThreadDetail = { ...thread, sequence: 2, status: 'Done' }

  expect(applyThreadFrame(undefined, frame)).toBeUndefined()
  expect(applyThreadFrame(other, frame)).toBe(other)
  expect(applyThreadFrame(newer, frame)).toBe(newer)
  expect(applyThreadFrame(thread, frame)).toBe(thread)
})

test('a failure read keeps the timeline and applies only to the same failed result', () => {
  const failed: ThreadDetail = {
    ...thread,
    status: 'Failed',
    alert: { kind: 'Failed', sequence: 1, reason: 'InvalidRequest', paused: false },
    unseenFailure: true,
    timeline: [{ _tag: 'Message', sequence: 1, role: 'User', text: 'Check', sentAt: null }],
  }

  const frame: ThreadFrame = {
    _tag: 'FailureRead',
    id: thread.id,
    sequence: 1,
    unseenFailure: false,
  }

  const newer: ThreadDetail = { ...failed, sequence: 2 }
  const other: ThreadDetail = { ...failed, id: ThreadId.make('other') }
  const seen = applyThreadFrame(failed, frame)

  expect(seen).toEqual({ ...failed, unseenFailure: false })
  expect(seen?.timeline).toBe(failed.timeline)
  expect(applyThreadFrame(newer, frame)).toBe(newer)
  expect(applyThreadFrame(other, frame)).toBe(other)
  expect(applyThreadFrame(thread, frame)).toBe(thread)
})

test('keeps equal messages by reference without hiding an edited reply', () => {
  const prompt = {
    _tag: 'Message',
    sequence: 1,
    role: 'User',
    text: 'Check',
    sentAt: null,
  } as const

  const reply = { ...prompt, sequence: 2, role: 'Assistant', text: 'Pending' } as const

  const updated = applyThreadFrame(
    { ...thread, timeline: [prompt, reply] },
    {
      _tag: 'Detail',
      thread: { ...thread, timeline: [{ ...prompt }, { ...reply, text: 'Done' }] },
    },
  )

  expect(updated?.timeline[0]).toBe(prompt)
  expect(updated?.timeline[1]).toMatchObject({ text: 'Done' })
})

const workspacePeer = Effect.gen(function* () {
  const encode = Schema.encodeSync(WireWorkspace)
  const resumes: Array<string | undefined> = []
  const ended = yield* Queue.unbounded<void>()

  const requests =
    yield* Queue.unbounded<
      (snapshot: WireWorkspace | Socket.SocketError) => Effect.Effect<boolean>
    >()

  const request = Schema.is(
    Schema.Struct({
      tag: Schema.Literal('WatchWorkspace'),
      headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
      id: Schema.Union([Schema.String, Schema.Number]),
    }),
  )

  const socket = Layer.effect(
    Socket.Socket,
    Effect.gen(function* () {
      const frames = yield* Queue.unbounded<string, Socket.SocketError>()

      yield* Effect.addFinalizer(() => Queue.offer(ended, undefined))

      const codec = RpcSerialization.json.makeUnsafe()

      const write: Socket.Writer['write'] = (data) =>
        Effect.gen(function* () {
          if (Socket.isCloseEvent(data)) {
            return
          }

          for (const message of codec.decode(data)) {
            if (request(message)) {
              const headers = Object.fromEntries(message.headers)

              expect(headers['x-harness-workspace-sync']).toBe('1')

              resumes.push(headers['x-harness-workspace-resume'])

              yield* Queue.offer(requests, (snapshot) =>
                Socket.isSocketError(snapshot)
                  ? Queue.fail(frames, snapshot)
                  : Queue.offer(
                      frames,
                      JSON.stringify({
                        _tag: 'Chunk',
                        requestId: message.id,
                        values: [encode(snapshot)],
                      }),
                    ),
              )
            }
          }
        })

      return Socket.make({
        reader: Effect.succeed({
          pull: Effect.map(Queue.take(frames), (frame) => [frame] as const),
          upgrade: Socket.SocketUpgradeError.unsupported,
        }),
        writer: Effect.succeed({
          write,
          writeAll: (batch) => Effect.forEach(batch, write, { discard: true }),
        }),
      })
    }),
  )

  const protocol = workspaceSocketProtocol.pipe(Layer.provide(socket))
  const watches = workspaceWatches(protocol, { token: () => undefined, lock: () => undefined })
  const updates = yield* Queue.unbounded<typeof WatchedWorkspace.Type>()

  yield* WorkspaceWatch.use((watch) =>
    Stream.runForEach(watch, (value) => Queue.offer(updates, value)),
  ).pipe(Effect.provide(watches), Effect.forkScoped)

  return { updates, resumes, ended: Queue.take(ended), subscribe: Queue.take(requests) }
})

const workspaceLogs = (events: Array<unknown>) =>
  Logger.layer([Logger.map(Logger.formatStructured, ({ message }) => events.push(message))])

const recoveryReports = (requests: Array<unknown>, reply: Effect.Effect<Response>) => {
  const http = HttpClient.makeWith<
    HttpClientError.HttpClientError,
    never,
    HttpClientError.HttpClientError,
    never
  >(
    (input) =>
      Effect.gen(function* () {
        const request = yield* input
        const body = yield* HttpServerRequest.fromClientRequest(request).json.pipe(Effect.orDie)

        requests.push({ path: request.url, authorization: request.headers.authorization, body })

        return HttpClientResponse.fromWeb(request, yield* reply)
      }),
    Effect.succeed,
  )

  return workspaceRecoveryReports(Redacted.make('fixture')).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
  )
}

const pendingRecoveryReport = Effect.gen(function* () {
  const started = yield* Deferred.make<AbortSignal>()

  const send = (input: Request | URL | string, init?: RequestInit) => {
    const { signal } = new Request(input, init)

    Deferred.doneUnsafe(started, Effect.succeed(signal))

    return new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }

  const reports = workspaceRecoveryReports(Redacted.make('fixture')).pipe(
    Layer.updateService(HttpClient.HttpClient, (client) =>
      HttpClient.makeWith(
        (input) =>
          client.postprocess(
            Effect.map(input, HttpClientRequest.prependUrl('https://fixture.test')),
          ),
        client.preprocess,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(
      Layer.succeed(FetchHttpClient.Fetch, Object.assign(send, { preconnect: fetch.preconnect })),
    ),
  )

  const session = yield* Layer.build(reports)

  yield* workspaceRecovered(
    { start: 0n, cause: 'StreamEnded', connectedMs: 0, hadLiveWorkspace: true },
    { threads: [row], preview: false },
  ).pipe(Effect.provide(session))

  const signal = yield* Deferred.await(started)

  expect(signal.aborted).toBe(false)

  return signal
})

test('aborts a pending recovery fetch at two seconds while the session stays open', () =>
  Effect.gen(function* () {
    const signal = yield* pendingRecoveryReport

    yield* TestClock.adjust('1999 millis')

    expect(signal.aborted).toBe(false)

    yield* TestClock.adjust('1 millis')

    expect(signal.aborted).toBe(true)
  }).pipe(
    Effect.scoped,
    Effect.provide([TestClock.layer(), workspaceLogs([])]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('ending the session aborts a pending recovery fetch before its deadline', () =>
  Effect.gen(function* () {
    const signal = yield* Effect.scoped(pendingRecoveryReport)

    expect(signal.aborted).toBe(true)
  }).pipe(
    Effect.provide([TestClock.layer(), workspaceLogs([])]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('keeps the workspace through a late frame, then recovers missed changes after prolonged silence', async () => {
  const events: Array<unknown> = []
  const initial = { threads: [row], preview: false }
  const delayed = { threads: [{ ...row, title: 'Review' }], preview: false }

  const recovered: Workspace = {
    threads: [{ ...row, title: 'Review', status: 'Done' }],
    preview: false,
  }

  const received = await Effect.gen(function* () {
    const { updates, subscribe } = yield* workspacePeer
    const send = yield* subscribe

    yield* send(initial)

    const first = yield* Queue.take(updates)

    yield* TestClock.adjust('12 seconds')

    yield* send(delayed)

    const late = yield* Queue.take(updates)

    expect(late).toEqual(delayed)
    expect(events).toEqual([])

    yield* TestClock.adjust('22 seconds')

    const reconnecting = yield* Queue.take(updates)
    const resume = yield* subscribe

    expect(events).toEqual([
      { event: 'workspace.disconnected', cause: 'PingTimeout', connectedMs: 30_000 },
    ])

    yield* resume(recovered)

    return [first, reconnecting, yield* Queue.take(updates)]
  }).pipe(
    Effect.scoped,
    Effect.provide([TestClock.layer(), workspaceLogs(events)]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(received).toEqual([
    initial,
    { ...delayed, reconnecting: true, reconnectGeneration: 1 },
    { ...recovered, reconnectGeneration: 1 },
  ])

  expect(events).toEqual([
    { event: 'workspace.disconnected', cause: 'PingTimeout', connectedMs: 30_000 },
    { event: 'workspace.recovered', cause: 'PingTimeout', durationMs: 4000 },
  ])
})

test('does not report a retry before the first confirmed workspace as a recovered outage', async () => {
  const requests: Array<unknown> = []

  await Effect.gen(function* () {
    const { updates, subscribe, ended } = yield* workspacePeer
    const first = yield* subscribe

    yield* first(new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1006 }) }))

    yield* ended

    yield* TestClock.adjust('1 second')

    const retry = yield* subscribe

    yield* retry({ threads: [row], preview: false })

    yield* Queue.take(updates)

    yield* TestClock.adjust('1 second')
  }).pipe(
    Effect.scoped,
    Effect.provide([TestClock.layer(), workspaceLogs([]), recoveryReports(requests, Effect.never)]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(requests).toEqual([])
})

test('reports one outage across socket closes without logging close details or normal teardown', async () => {
  const events: Array<unknown> = []
  const counters: Array<unknown> = []
  const requests: Array<unknown> = []

  const logs = Logger.layer([
    Logger.map(Logger.formatStructured, ({ message, annotations }) => {
      events.push(message)

      counters.push(annotations)
    }),
  ])

  const snapshot = { threads: [row], preview: false }

  const closed = new Socket.SocketError({
    reason: new Socket.SocketCloseError({ code: 1006, closeReason: 'private reason' }),
  })

  await Effect.gen(function* () {
    const { updates, subscribe } = yield* workspacePeer
    const send = yield* subscribe

    yield* send(snapshot)

    yield* Queue.take(updates)

    yield* send({ ...snapshot, threads: [row, { ...row, id: ThreadId.make('extra') }] })

    yield* Queue.take(updates)

    yield* TestClock.adjust('2 seconds')

    yield* send(closed)

    yield* Queue.take(updates)

    yield* TestClock.adjust('1 second')

    const retry = yield* subscribe

    yield* retry(closed)

    yield* TestClock.adjust('1 second')

    const resume = yield* subscribe

    expect(requests).toEqual([])

    yield* resume(snapshot)

    yield* Queue.take(updates)

    yield* resume(closed)

    expect(yield* Queue.take(updates)).toMatchObject({ reconnecting: true })

    yield* TestClock.adjust('3 seconds')
  }).pipe(
    Effect.scoped,
    Effect.provide([TestClock.layer(), logs, recoveryReports(requests, Effect.never)]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(events).toEqual([
    { event: 'workspace.disconnected', cause: 'SocketCloseError', connectedMs: 2000 },
    { event: 'workspace.recovered', cause: 'SocketCloseError', durationMs: 2000 },
    { event: 'workspace.disconnected', cause: 'SocketCloseError', connectedMs: 200 },
  ])

  expect(counters[0]).toMatchObject({ fullSnapshots: 2, receivedRows: 3 })
  expect(counters[1]).toMatchObject({ recoveryRows: 1 })
  expect(counters[2]).toMatchObject({ fullSnapshots: 1, receivedRows: 1 })

  expect(requests).toEqual([
    {
      path: '/rpc/',
      authorization: 'Bearer fixture',
      body: {
        _tag: 'Request',
        tag: 'ReportWorkspaceRecovery',
        id: expect.any(Number),
        headers: [],
        payload: {
          cause: 'SocketCloseError',
          connectedMs: 2000,
          recoveryMs: 2000,
          outcome: 'Snapshot',
        },
      },
    },
  ])
})

test('marks retained rows as reconnecting until a fresh snapshot reorders and edits them', async () => {
  const events: Array<unknown> = []
  const other = { ...row, id: ThreadId.make('other'), title: 'Other' }

  const initial = {
    threads: [row, other, { ...row, id: ThreadId.make('removed') }],
    preview: false,
  }

  const replacement = {
    threads: [{ ...other, title: 'Renamed' }, { ...row }, { ...row, id: ThreadId.make('added') }],
    preview: false,
  }

  const received = await Effect.gen(function* () {
    const rows = yield* Queue.unbounded<Workspace | null>()

    const protocol = workspaceProtocol(interruptibleWatch(rows), () => Stream.never)

    return yield* Effect.gen(function* () {
      const watch = yield* WorkspaceWatch
      const pull = yield* Stream.toPull(watch)

      yield* Queue.offer(rows, initial)

      const first = yield* pull

      yield* Queue.offer(rows, null)

      const reconnecting = yield* pull

      yield* Queue.offer(rows, replacement)

      const next = yield* Effect.forkChild(pull, { startImmediately: true })

      yield* TestClock.adjust('1 second')

      return [first, reconnecting, yield* Fiber.join(next)] as const
    }).pipe(
      Effect.provide(workspaceWatches(protocol, { token: () => undefined, lock: () => undefined })),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide([TestClock.layer(), workspaceLogs(events)]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(received).toEqual([
    [initial],
    [{ ...initial, reconnecting: true, reconnectGeneration: 1 }],
    [{ ...replacement, reconnectGeneration: 1 }],
  ])

  expect(received[2][0].threads[1]).toBe(received[0][0].threads[0])

  expect(events).toEqual([
    { event: 'workspace.disconnected', cause: 'Unavailable' },
    { event: 'workspace.recovered', cause: 'Unavailable', durationMs: 400 },
  ])
})

test('applies only a delta based on the held list and keeps that list until a replacement after a gap', () =>
  Effect.gen(function* () {
    const traffic: Array<unknown> = []

    const logs = Logger.layer([
      Logger.map(Logger.formatStructured, ({ annotations }) => traffic.push(annotations)),
    ])

    const { updates, subscribe } = yield* workspacePeer.pipe(Effect.provide(logs))
    const send = yield* subscribe
    const other = { ...row, id: ThreadId.make('other') }
    const from = { epoch: 'live', sequence: 1, fingerprint: 'initial' }
    const cursor = { ...from, sequence: 2, fingerprint: 'renamed' }

    yield* send({ threads: [row, other], preview: false, sync: { _tag: 'Snapshot', cursor: from } })

    const first = yield* Queue.take(updates)
    const renamed = { ...row, title: 'Changed' }
    const sync = { _tag: 'Delta', from, cursor, indices: [0], removals: [] } as const

    yield* send({ threads: [renamed], preview: false, sync })

    const changed = yield* Queue.take(updates)

    expect(changed).toEqual({ threads: [renamed, other], preview: false })

    expect(changed.threads[1]).toBe(first.threads[1])

    yield* send({ threads: [row], preview: false, sync })

    expect(yield* Queue.take(updates)).toEqual({
      ...changed,
      reconnecting: true,
      reconnectGeneration: 1,
    })

    expect(traffic[0]).toMatchObject({ fullSnapshots: 1, deltas: 1, receivedRows: 4 })

    yield* TestClock.adjust('1 second')

    const retry = yield* subscribe

    yield* retry({ threads: [other], preview: false })

    const reset = yield* Queue.take(updates)

    expect(reset.threads[0]).toBe(first.threads[1])

    expect(reset).toEqual({
      threads: [other],
      preview: false,
      reconnectGeneration: 1,
    })
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

const place = (id: string, position: number) => ({ ...row, id: ThreadId.make(id), position })

test('lists the latest position first while each delta still follows the order of the server', () =>
  Effect.gen(function* () {
    const { updates, subscribe } = yield* workspacePeer
    const send = yield* subscribe
    const from = { epoch: 'live', sequence: 1, fingerprint: 'initial' }
    const cursor = { ...from, sequence: 2, fingerprint: 'raised' }
    const threads = [place('a', 10), place('b', 30), place('c', 20)]

    yield* send({ threads, preview: false, sync: { _tag: 'Snapshot', cursor: from } })

    const listed = Effect.map(Queue.take(updates), (next) => next.threads.map(({ id }) => `${id}`))

    expect(yield* listed).toEqual(['b', 'c', 'a'])

    yield* send({
      threads: [place('b', 20)],
      preview: false,
      sync: { _tag: 'Delta', from, cursor, indices: [1], removals: [] },
    })

    expect(yield* listed).toEqual(['b', 'c', 'a'])
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

const reconnectWorkspace = Effect.gen(function* () {
  const peer = yield* workspacePeer
  const send = yield* peer.subscribe
  const checkpoint = { epoch: 'a'.repeat(32), sequence: 7 }
  const cursor = { checkpoint, epoch: 'live', sequence: 2, fingerprint: 'held' }

  yield* send({ threads: [row], preview: false, sync: { _tag: 'Snapshot', cursor } })

  const initial = yield* Queue.take(peer.updates)

  yield* send(new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1006 }) }))

  expect(yield* Queue.take(peer.updates)).toEqual({
    threads: [row],
    preview: false,
    reconnecting: true,
    reconnectGeneration: 1,
  })

  yield* peer.ended

  yield* TestClock.adjust('1 second')

  const resume = yield* peer.subscribe

  expect(peer.resumes).toEqual([undefined, JSON.stringify(cursor)])

  return { ...peer, resume, cursor, initial }
})

test('publishes live to preview and preview to live recoveries without reporting either', async () => {
  const requests: Array<unknown> = []

  await Effect.gen(function* () {
    const { updates, subscribe, ended, resume } = yield* reconnectWorkspace
    const preview = { threads: [{ ...row, id: ThreadId.make('demo') }], preview: true }

    yield* resume(preview)

    expect(yield* Queue.take(updates)).toEqual({ ...preview, reconnectGeneration: 1 })

    yield* resume(new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1006 }) }))

    expect(yield* Queue.take(updates)).toEqual({
      ...preview,
      reconnecting: true,
      reconnectGeneration: 2,
    })

    yield* ended

    yield* TestClock.adjust('1 second')

    expect(requests).toEqual([])

    const live = yield* subscribe

    yield* live({ threads: [row], preview: false })

    expect(yield* Queue.take(updates)).toEqual({
      threads: [row],
      preview: false,
      reconnectGeneration: 2,
    })

    yield* TestClock.adjust('1 second')

    expect(requests).toEqual([])
  }).pipe(
    Effect.scoped,
    Effect.provide([TestClock.layer(), workspaceLogs([]), recoveryReports(requests, Effect.never)]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('a verified synchronized resume retains the rows and reports Synchronized exactly once', async () => {
  const requests: Array<unknown> = []

  await Effect.gen(function* () {
    const { updates, resume, cursor, initial } = yield* reconnectWorkspace

    yield* resume({
      threads: [],
      preview: false,
      sync: {
        _tag: 'Synchronized',
        cursor,
        proof: 'c0af542127f911d3b2ed258c82e4aaed0258e2a7220d2a30d315d1f759e0cc4e',
      },
    })

    const recovered = yield* Queue.take(updates)

    expect(recovered).toEqual({ threads: [row], preview: false, reconnectGeneration: 1 })
    expect(recovered.threads[0]).toBe(initial.threads[0])

    yield* TestClock.adjust('2 seconds')

    expect(requests).toHaveLength(1)

    expect(requests[0]).toMatchObject({
      body: {
        tag: 'ReportWorkspaceRecovery',
        payload: { cause: 'SocketCloseError', outcome: 'Synchronized', recoveryMs: 1000 },
      },
    })
  }).pipe(
    Effect.scoped,
    Effect.provide([TestClock.layer(), workspaceLogs([]), recoveryReports(requests, Effect.never)]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('a verified resume delta publishes the recovered list without a reset', async () => {
  const events: Array<unknown> = []
  const requests: Array<unknown> = []
  const refused = recoveryReports(requests, Effect.succeed(new Response(null, { status: 401 })))

  await Effect.gen(function* () {
    const { updates, resumes, ended, resume, cursor: from } = yield* reconnectWorkspace
    const added = { ...row, id: ThreadId.make('added'), title: 'Added' }
    const checkpoint = { ...from.checkpoint, sequence: 10 }
    const cursor = { ...from, checkpoint, sequence: 3, fingerprint: 'recovered' }

    yield* resume({
      threads: [added],
      preview: false,
      sync: {
        _tag: 'Delta',
        from,
        cursor,
        indices: [0],
        removals: [ThreadId.make('offline')],
        proof: 'dbe982e8bdd270e28bb78fcb47aa139809880e8493290715dc92da68b14e0b30',
      },
    })

    expect(yield* Effect.race(Queue.take(updates), ended)).toEqual({
      threads: [added, row],
      preview: false,
      reconnectGeneration: 1,
    })

    expect(events.at(-1)).toMatchObject({ event: 'workspace.recovered' })

    yield* TestClock.adjust('2 seconds')

    expect(resumes).toEqual([undefined, JSON.stringify(from)])

    expect(requests).toMatchObject([
      { body: { payload: { cause: 'SocketCloseError', outcome: 'Delta', recoveryMs: 1000 } } },
    ])
  }).pipe(
    Effect.scoped,
    Effect.provide([TestClock.layer(), workspaceLogs(events), refused]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('a wrong recovery checksum forces a fresh subscription without reporting success or blanking the list', async () => {
  const events: Array<unknown> = []
  const requests: Array<unknown> = []

  await Effect.gen(function* () {
    const { updates, subscribe, resumes, ended, resume, cursor } = yield* reconnectWorkspace

    yield* resume({
      threads: [],
      preview: false,
      sync: { _tag: 'Synchronized', cursor, proof: '0'.repeat(64) },
    })

    yield* ended

    yield* TestClock.adjust('2 seconds')

    const reset = yield* subscribe

    expect(resumes.at(-1)).toBe('reset')
    expect(yield* Queue.size(updates)).toBe(0)
    expect(events).toHaveLength(1)
    expect(requests).toEqual([])

    yield* reset({ threads: [], preview: false })

    expect(yield* Queue.take(updates)).toEqual({
      threads: [],
      preview: false,
      reconnectGeneration: 1,
    })

    expect(events.at(-1)).toMatchObject({ event: 'workspace.recovered' })

    yield* TestClock.adjust('1 second')

    expect(requests).toMatchObject([
      { body: { payload: { cause: 'SocketCloseError', outcome: 'Snapshot', recoveryMs: 3000 } } },
    ])
  }).pipe(
    Effect.scoped,
    Effect.provide([
      TestClock.layer(),
      workspaceLogs(events),
      recoveryReports(requests, Effect.never),
    ]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
