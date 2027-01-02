import { beforeAll, expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { environmentPath } from '@harness/contracts/workspace-environment'
import { workspaceRpcPath } from '@harness/contracts/workspace-rpc'
import { Effect, Exit, Fiber, Option, Stream } from 'effect'

import { workspaceFailure } from '../../web/src/workspace/services/WorkspaceClient.ts'
import { upload } from './attachments.fixture.ts'
import { connect, id, node } from './environment-node.fixture.ts'
import { run } from './scenario.test-utils.ts'

const inputId = InputId.make('same-input')

type Connection = Effect.Success<ReturnType<typeof connect>>

const submit = (connection: Connection, text: string) =>
  Effect.gen(function* () {
    const detail = connection.watch(id).pipe(
      Stream.filter((view) => view.status === 'Done'),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    )

    const [receipt, latest] = yield* Effect.all(
      [connection.rpc.SubmitThreadInput({ id, inputId, text }), detail],
      { concurrency: 'unbounded' },
    )

    return { receipt, latest: latest.timeline }
  })

const holdReply = () => {
  const accepted = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()

  return {
    accepted: Effect.promise(() => accepted.promise),
    release: () => released.resolve(),
    fail: () => released.reject(new Error('Connection reset')),
    reply: (reply: Response) =>
      new Response(
        new ReadableStream(
          {
            async pull(controller) {
              accepted.resolve()

              await released.promise

              controller.enqueue(new Uint8Array(await reply.arrayBuffer()))

              controller.close()
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: reply.headers },
      ),
  }
}

const unopened = Effect.fnUntraced(function* (key: Uint8Array) {
  const server = yield* node('C reply', key)

  const opened = Promise.withResolvers<{ end: () => void }>()
  let stalling = true

  const closed = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open: (socket) => {
        if (stalling) {
          stalling = false

          opened.resolve(socket)
        } else {
          socket.end()
        }
      },
      data: () => undefined,
    },
  })

  yield* Effect.addFinalizer(() => Effect.sync(() => closed.stop(true)))

  const gates: Array<ReturnType<typeof holdReply>> = []

  const connection = yield* connect(
    server.target,
    (path, reply) => (path === workspaceRpcPath ? gates.shift()?.reply(reply) : undefined) ?? reply,
    `http://127.0.0.1:${closed.port}`,
  )

  const held = Effect.fnUntraced(function* <A, E>(call: Effect.Effect<A, E>) {
    const gate = holdReply()

    gates.push(gate)

    const fiber = yield* call.pipe(Effect.exit, Effect.forkScoped)

    yield* gate.accepted

    return { gate, exit: Fiber.join(fiber) }
  })

  const { rpc } = connection

  yield* rpc.GetThread({ id })

  const submission = yield* held(rpc.SubmitThreadInput({ id, inputId, text: 'C prompt' }))
  const doomed = yield* held(rpc.GetThread({ id }))

  const late = yield* connection.update.pipe(Stream.runHead, Effect.flip, Effect.forkScoped)
  const stalled = yield* Effect.promise(() => opened.promise)

  const unproven = yield* Effect.all(
    Array.from({ length: 3 }, () => connection.update.pipe(Stream.runHead, Effect.flip)),
    { concurrency: 'unbounded' },
  )

  yield* Effect.all([rpc.GetThread({ id }), rpc.GetThread({ id })], { concurrency: 'unbounded' })

  const fresh = yield* held(rpc.GetThread({ id }))

  doomed.gate.fail()

  const reset = yield* doomed.exit

  stalled.end()

  yield* Fiber.join(late)

  yield* rpc.GetThread({ id })

  submission.gate.release()

  fresh.gate.release()

  const receipt = yield* submission.exit
  const read = yield* fresh.exit
  const broken = yield* held(rpc.GetThread({ id }))

  broken.gate.fail()

  yield* broken.exit

  yield* rpc.GetThread({ id })

  const confirmed = yield* submit(yield* connect(server.target), 'C prompt')

  return {
    unproven,
    receipt,
    confirmed,
    reset: reset._tag,
    read: read._tag,
    paths: connection.requests.map(({ path }) => path),
    runs: server.provider.requests.length,
  }
})

const scenario = Effect.gen(function* () {
  const key = crypto.getRandomValues(new Uint8Array(32))
  const first = yield* node('A reply', key)
  const second = yield* node('B reply', key)
  const a = yield* connect(first.target)
  const b = yield* connect(second.target)

  const [left, right] = yield* Effect.all([submit(a, 'A prompt'), submit(b, 'B prompt')], {
    concurrency: 'unbounded',
  })

  const wrong = yield* connect({ ...second.target, expected: first.target.expected })

  const rejected = yield* Effect.all(
    [
      wrong.rpc
        .SubmitThreadInput({ id, inputId: InputId.make('foreign'), text: 'Must not arrive' })
        .pipe(Effect.exit),
      wrong.rpc.UploadAttachment(upload).pipe(Effect.exit),
      wrong.watch(id).pipe(Stream.runHead, Effect.flip),
    ],
    { concurrency: 'unbounded' },
  )

  const split = yield* connect(first.target, undefined, second.target.origin)

  yield* split.rpc.GetThread({ id })

  const refused = yield* split.watch(id).pipe(Stream.runHead, Effect.flip)

  const silent = yield* unopened(key)
  const answered = yield* connect(first.target)

  yield* answered.rpc.GetThread({ id })

  const declined = yield* answered.update.pipe(Stream.runHead, Effect.flip)

  yield* answered.rpc.GetThread({ id })

  const reply = holdReply()

  const old = yield* connect(first.target, (path, response) =>
    path === workspaceRpcPath ? reply.reply(response) : response,
  )

  const pull = yield* old.workspace.pipe(Stream.rechunk(1), Stream.toPull)
  const [initial] = yield* pull
  const sibling = yield* old.watch(id).pipe(Stream.toPull)

  yield* sibling

  const pending = yield* old.rpc
    .GetThread({ id })
    .pipe(Effect.mapError(workspaceFailure), Effect.flip, Effect.forkChild)

  yield* reply.accepted

  const operation = yield* old.update.pipe(Stream.runHead, Effect.flip)
  const beforeDisconnect = old.sockets[0]?.readyState

  old.sockets[0]?.close()

  const [stale] = yield* pull
  const late = yield* Fiber.join(pending)

  reply.release()

  const siblingState = old.sockets[1]?.readyState
  const other = yield* b.rpc.GetThread({ id })
  const [restored] = yield* pull

  const receipt = yield* old.rpc.SubmitThreadInput({ id, inputId, text: 'A prompt' })

  yield* old.close

  const activeSockets = old.sockets.filter((socket) => socket.readyState === WebSocket.OPEN).length
  const shut = yield* old.watch(id).pipe(Stream.runHead, Effect.exit)
  const attachment = yield* a.rpc.UploadAttachment(upload)

  const foreign = yield* b.rpc
    .SubmitThreadInput({
      id,
      inputId: InputId.make('foreign-image'),
      text: 'Other node',
      attachmentIds: [attachment.id],
    })
    .pipe(Effect.flip)

  return {
    first,
    second,
    left,
    right,
    wrong,
    split,
    silent,
    answered,
    declined,
    refused,
    rejected,
    late,
    operation,
    beforeDisconnect,
    siblingState,
    receipt,
    other,
    old,
    initial,
    stale,
    restored,
    shut,
    activeSockets,
    foreign,
  }
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await run(scenario)
})

test('concurrent HTTP submissions and socket projections keep equal native IDs separate', () => {
  const { first, second, left, right } = observed

  expect(first.environmentId).not.toBe(second.environmentId)
  expect(first.target.expected).toBe(first.environmentId)
  expect(second.target.expected).toBe(second.environmentId)
  expect(first.scope).not.toBe(second.scope)
  expect([left.receipt, right.receipt]).toEqual([inputId, inputId])
  expect(left.latest).toMatchObject([{ text: 'A prompt' }, { text: 'A reply' }])
  expect(right.latest).toMatchObject([{ text: 'B prompt' }, { text: 'B reply' }])
})

test('a valid session for the wrong database sends no bearer, command, upload or stream', () => {
  const { wrong, rejected } = observed

  expect(rejected[0]._tag).toBe('Failure')
  expect(rejected[1]._tag).toBe('Failure')
  expect(rejected[2].reason).toBe('EnvironmentMismatch')
  expect(wrong.locked()).toBe(false)
  expect(wrong.blocked()).toBe(true)
  expect(wrong.frames.join('')).not.toMatch(/Bearer|WatchThread|same-thread/u)
  expect(wrong.requests).toEqual([{ path: environmentPath, credential: false, body: 'Empty' }])
})

test('retiring a connection discards its late reply without interrupting the other node or replaying a run', () => {
  expect(observed.late.reason).toBe('Unavailable')
  expect(observed.receipt).toBe(inputId)
  expect(observed.first.provider.requests).toHaveLength(1)
  expect(observed.other.timeline).toMatchObject([{ text: 'B prompt' }, { text: 'B reply' }])
})

test('reconnects only after a fresh proof and keeps the last projection until the new one arrives', () => {
  const { old, initial, stale, restored, shut } = observed

  expect(initial.threads.map((thread) => thread.id)).toEqual([id])
  expect(stale.reconnecting).toBe(true)
  expect(stale.threads).toEqual(initial.threads)
  expect(restored.reconnecting).toBeUndefined()
  expect(restored.threads.map((thread) => thread.id)).toEqual([id])

  expect(old.requests.map(({ path }) => path)).toEqual([
    '/environment',
    '/rpc/',
    '/environment',
    '/rpc/',
  ])

  expect(shut._tag).toBe('Failure')
  expect(old.locked()).toBe(false)
  expect(observed.activeSockets).toBe(0)
})

test('an attachment uploaded to one environment is unknown to the other', () => {
  expect(observed.foreign.reason).toBe('UnknownAttachment')
})

test('a verified HTTP route never releases a bearer or thread ID on a misdirected live socket', () => {
  const { split, refused } = observed

  expect(refused.reason).toBe('EnvironmentMismatch')
  expect(split.frames.join('')).toContain('ProveEnvironment')
  expect(split.frames.join('')).not.toMatch(/Bearer|WatchThread|same-thread/u)
  expect(split.locked()).toBe(false)
  expect(split.blocked()).toBe(true)
})

test('only a failed call or an unproven socket on the current proof asks for one shared check', () => {
  const { unproven, receipt, confirmed, paths, runs } = observed.silent

  expect(unproven.map(({ reason }) => reason)).toEqual([
    'Unavailable',
    'Unavailable',
    'Unavailable',
  ])

  expect(receipt).toEqual(Exit.succeed(inputId))
  expect(confirmed.receipt).toBe(inputId)
  expect(confirmed.latest).toMatchObject([{ text: 'C prompt' }, { text: 'C reply' }])
  expect(runs).toBe(1)

  expect(paths).toEqual([
    '/environment',
    '/rpc/',
    '/rpc/',
    '/rpc/',
    '/environment',
    '/rpc/',
    '/rpc/',
    '/rpc/',
    '/rpc/',
    '/rpc/',
    '/environment',
    '/rpc/',
  ])
})

test('a call that fails on an older proof leaves the calls of a newer one running', () => {
  expect(observed.silent.reset).toBe('Failure')
  expect(observed.silent.read).toBe('Success')
})

test('an operation that the server declines keeps the proven route without another check', () => {
  const { answered, declined } = observed

  expect(declined.reason).toBe('Unavailable')
  expect(answered.requests.map(({ path }) => path)).toEqual(['/environment', '/rpc/', '/rpc/'])
})

test('a rejected operation and then a failed watch leave healthy sibling sockets alone', () => {
  expect(observed.operation.reason).toBe('Unavailable')
  expect(observed.beforeDisconnect).toBe(WebSocket.OPEN)
  expect(observed.siblingState).toBe(WebSocket.OPEN)
})

test('each replacement socket proves its identity before the first watch', () => {
  const watches = observed.old.frames.filter((sent) => sent.join('').includes('WatchWorkspace'))

  expect(watches).toHaveLength(2)

  for (const sent of watches) {
    expect(sent[0]).toContain('ProveEnvironment')
    expect(sent[0]).not.toMatch(/Bearer|WatchWorkspace/u)
    expect(sent[1]).toContain('WatchWorkspace')
  }

  expect(watches[0]?.[0]).not.toBe(watches[1]?.[0])
})

test('protected commands never give the HTTP listener a bearer or clear RPC payload', () => {
  const sent = observed.old.requests.filter(({ path }) => path === workspaceRpcPath)

  expect(sent.length).toBeGreaterThanOrEqual(2)

  for (const request of sent) {
    expect(request.credential).toBe(false)
    expect(request.body).not.toMatch(/GetThread|SubmitThreadInput|same-thread|A prompt/u)
  }
})
