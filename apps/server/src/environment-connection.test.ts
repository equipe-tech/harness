import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { InputId, ThreadId } from '@harness/contracts/ids'
import {
  environmentHeader,
  environmentPath,
  WorkspaceEnvironment,
} from '@harness/contracts/workspace-environment'
import { workspaceRpcPath, workspaceScopeHeader } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schema,
  Scope,
  Stream,
} from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { Socket } from 'effect/socket'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  stubModel,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { workspaceConnection } from '../../web/src/workspace/services/EnvironmentConnection.ts'
import {
  ThreadWatch,
  WorkspaceClient,
  WorkspaceWatch,
} from '../../web/src/workspace/services/WorkspaceClient.ts'
import { upload } from './attachments.fixture.ts'
import { loadEnvironmentId } from './environment-identity.ts'
import { previewProjectFolders } from './preview-project-folders.ts'
import { run, serve } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { ThreadExecution } from './thread-execution.ts'
import { localWorkspace } from './workspace.ts'

const id = ThreadId.make('same-thread')
const inputId = InputId.make('same-input')
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(WorkspaceEnvironment))

const node = Effect.fnUntraced(function* (name: string, key: Uint8Array) {
  const fs = yield* FileSystem.FileSystem
  const cwd = yield* fs.makeTempDirectoryScoped()
  const database = join(cwd, 'threads.sqlite')
  const environmentId = yield* loadEnvironmentId(database)
  const threads = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)

  yield* threads.create({
    startId: id,
    cwd,
    systemPrompt: 'Fixture',
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
  })

  const provider = scriptedProvider(
    [() => Stream.make(assistantText(name), responseEnded())],
    [{ ...stubModel, imageInput: true, imageRequestByteLimit: 1024 }],
  )

  const execution = yield* serve(database, provider)

  const { url, pairingLink } = yield* serveWorkspace({
    environmentId,
    port: 0,
    token: Redacted.make(crypto.randomUUID()),
    sessionKey: key,
    workspace: localWorkspace(database, execution.authority),
    folders: previewProjectFolders,
    execution: Layer.succeed(ThreadExecution, execution),
  })

  if (!pairingLink) {
    return yield* Effect.die('No pairing link')
  }

  const code = new URLSearchParams(new URL(yield* pairingLink).hash.slice(1)).get('token')

  const response = yield* Effect.promise(() =>
    fetch(new URL('/session', url), {
      method: 'POST',
      headers: { origin: url.origin },
      body: code,
    }),
  )

  const descriptor = decode(response.headers.get(environmentHeader))
  const token = Redacted.make(yield* Effect.promise(() => response.text()))

  return {
    environmentId,
    scope: response.headers.get(workspaceScopeHeader),
    target: { _tag: 'Paired' as const, expected: descriptor.id, origin: url.origin, token },
    provider,
  }
})

type Endpoint = Effect.Success<ReturnType<typeof node>>['target']

const connect = Effect.fnUntraced(function* (
  target: Endpoint,
  intercept: (path: string) => Effect.Effect<void> = () => Effect.void,
  socketOrigin = target.origin,
) {
  const scope = yield* Scope.fork(yield* Effect.scope)
  const requests: Array<{ path: string; credential: boolean; body: string }> = []
  const sockets: Array<WebSocket> = []
  const frames: Array<string> = []
  let locked = false

  const socket = Layer.succeed(Socket.WebSocketConstructor, (address) => {
    const url = new URL(address)

    url.host = new URL(socketOrigin).host

    const ws = new WebSocket(url, { headers: { origin: socketOrigin } })
    const send = ws.send.bind(ws)

    ws.send = (message) => {
      frames.push(String(message))

      return send(message)
    }

    sockets.push(ws)

    return ws
  })

  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(
      HttpClient.HttpClient,
      HttpClient.transform((send, request) =>
        Effect.gen(function* () {
          const path = new URL(request.url).pathname

          requests.push({
            path,
            credential: request.headers.authorization !== undefined,
            body: request.body._tag,
          })

          const response = yield* send

          yield* intercept(path)

          return response
        }),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

  const transport = workspaceConnection(target, () => {
    locked = true
  }).pipe(Layer.provide([http, socket]))

  const context = yield* Layer.buildWithScope(
    WorkspaceClient.layer.pipe(Layer.provideMerge(transport)),
    scope,
  )

  return {
    rpc: Context.get(context, WorkspaceClient),
    watch: Context.get(context, ThreadWatch),
    workspace: Context.get(context, WorkspaceWatch),
    close: Scope.close(scope, Exit.void),
    locked: () => locked,
    requests,
    sockets,
    frames,
  }
})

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
  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()

  const old = yield* connect(first.target, (path) =>
    path === workspaceRpcPath
      ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
      : Effect.void,
  )

  const pull = yield* old.workspace.pipe(Stream.rechunk(1), Stream.toPull)
  const [initial] = yield* pull
  const pending = yield* old.rpc.GetThread({ id }).pipe(Effect.forkChild)

  yield* Deferred.await(started)

  old.sockets[0]?.close()

  const [stale] = yield* pull
  const other = yield* b.rpc.GetThread({ id })
  const [restored] = yield* pull

  yield* Deferred.succeed(release, undefined)

  const late = yield* Fiber.await(pending)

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
    refused,
    rejected,
    late,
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
  expect(rejected[2].reason).toBe('Unauthorized')
  expect(wrong.locked()).toBe(true)
  expect(wrong.frames.join('')).not.toMatch(/Bearer|WatchThread|same-thread/u)
  expect(wrong.requests).toEqual([{ path: environmentPath, credential: false, body: 'Empty' }])
})

test('retiring a connection discards its late reply without interrupting the other node or replaying a run', () => {
  expect(observed.late._tag).toBe('Failure')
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

  expect(refused.reason).toBe('Unauthorized')
  expect(split.frames.join('')).toContain('ProveEnvironment')
  expect(split.frames.join('')).not.toMatch(/Bearer|WatchThread|same-thread/u)
  expect(split.locked()).toBe(true)
})
