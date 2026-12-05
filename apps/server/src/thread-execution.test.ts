import { afterAll, beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices, BunSocket } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import {
  WorkspaceRpc,
  workspaceRpcPath,
  workspaceSocketPath,
} from '@harness/contracts/workspace-rpc'
import {
  ThreadCatalog,
  threadCatalogLayer,
  withThreadLock,
} from '@harness/thread-runtime/thread-runtime'
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Result,
  Scope,
  Stream,
} from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { Socket } from 'effect/socket'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { serveWorkspace } from './server.ts'
import { threadExecutionLayer } from './thread-execution.ts'
import { localWorkspace } from './workspace.ts'

const scope = Scope.makeUnsafe()
const access = Redacted.make('thread-execution-fixture')
const authorization = `Bearer ${Redacted.value(access)}`
const finalText = 'Saved the requested answer.'
const originalInput = InputId.make('browser-attempt')

const httpClient = (url: URL) => {
  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(
      HttpClient.HttpClient,
      HttpClient.mapRequest(
        HttpClientRequest.setHeaders({ Origin: url.origin, Authorization: authorization }),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

  return RpcClient.make(WorkspaceRpc.omit('WatchThread')).pipe(
    Effect.provide(
      RpcClient.layerProtocolHttp({ url: new URL(workspaceRpcPath, url).href }).pipe(
        Layer.provide([http, RpcSerialization.layerJson]),
      ),
    ),
  )
}

const watch = (url: URL, id: ThreadId, credential: string) => {
  const address = new URL(workspaceSocketPath, url)

  address.protocol = 'ws:'

  const transport = RpcClient.layerProtocolSocket().pipe(
    Layer.provide([
      RpcSerialization.layerJson,
      Socket.layerWebSocket(address.href, { headers: { Origin: url.origin } }).pipe(
        Layer.provide(BunSocket.layerWebSocketConstructor),
      ),
    ]),
  )

  return Stream.unwrap(
    RpcClient.make(WorkspaceRpc.omit('GetWorkspace', 'GetThread', 'SubmitThreadInput')).pipe(
      Effect.map((client) =>
        client.WatchThread({ id }, { headers: { authorization: credential } }),
      ),
    ),
  ).pipe(Stream.provide(transport))
}

const start = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-thread-execution-' })
  const database = join(directory, 'threads.sqlite')
  const release = yield* Deferred.make<void>()
  const atAnswer = yield* Deferred.make<void>()

  const provider = scriptedProvider([
    () =>
      Stream.make(toolCall('read', 'fixture-call', { path: 'note.txt' }), responseEnded('ToolUse')),
    () =>
      Stream.fromEffect(
        Deferred.succeed(atAnswer, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Stream.drain, Stream.concat(Stream.make(assistantText(finalText), responseEnded()))),
  ])

  yield* fs.writeFileString(join(directory, 'note.txt'), 'Fixture file contents.')

  const id = yield* Effect.gen(function* () {
    const catalog = yield* ThreadCatalog

    return yield* catalog.create({
      cwd: directory,
      systemPrompt: 'Fixture system prompt.',
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
      toolMode: 'direct',
    })
  }).pipe(Effect.provide(threadCatalogLayer(database)))

  yield* ThreadStore.pipe(Effect.provide(ThreadStore.sqlite(database)))

  const { url } = yield* serveWorkspace({
    port: 0,
    token: access,
    workspace: localWorkspace(database),
    execution: threadExecutionLayer(database, () => provider.layer).pipe(
      Layer.provide(BunServices.layer),
    ),
  })

  return { url, database, id, atAnswer, release }
})

const scenario = (fixture: Effect.Success<typeof start>) =>
  Effect.gen(function* () {
    const { url, database, id, release, atAnswer } = fixture
    const rpc = yield* httpClient(url)
    const request = { id, inputId: originalInput, text: 'Read the saved note.' }
    const stream = watch(url, id, authorization)
    const initial = yield* stream.pipe(Stream.runHead, Effect.map(Option.getOrThrow))

    const blocked = yield* withThreadLock(
      database,
      id,
      rpc.SubmitThreadInput(request).pipe(Effect.result),
    )

    const observer = yield* stream.pipe(
      Stream.filter((snapshot) =>
        snapshot.timeline.some((entry) => entry._tag === 'Tool' && entry.succeeded),
      ),
      Stream.runHead,
      Effect.forkChild,
    )

    const accepted = yield* rpc.SubmitThreadInput(request)

    yield* Deferred.await(atAnswer)

    const active = Option.getOrThrow(yield* Fiber.join(observer))

    const busy = yield* rpc
      .SubmitThreadInput({ ...request, inputId: InputId.make('different-input') })
      .pipe(Effect.result)

    const repeated = yield* rpc.SubmitThreadInput(request)

    const unauthorized = yield* watch(url, id, 'Bearer incorrect').pipe(
      Stream.runHead,
      Effect.result,
    )

    yield* Deferred.succeed(release, undefined)

    const restored = yield* stream.pipe(
      Stream.filter(
        (snapshot) =>
          snapshot.execution !== 'Running' &&
          snapshot.timeline.some((entry) => entry._tag === 'Message' && entry.text === finalText),
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    )

    yield* rpc.SubmitThreadInput(request)

    const saved = yield* rpc.GetThread({ id })

    const events = yield* Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
    )

    const receipts = events.filter(
      (event) => event._tag === 'InputQueued' && event.inputId === request.inputId,
    )

    return {
      initial,
      blocked,
      accepted,
      active,
      busy,
      repeated,
      unauthorized,
      restored,
      saved,
      receipts,
    }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

let observed: Effect.Success<ReturnType<typeof scenario>>

beforeAll(async () => {
  observed = await start.pipe(
    Effect.flatMap(scenario),
    Effect.provideService(Scope.Scope, scope),
    Effect.provide(BunServices.layer),
    Effect.runPromise,
  )
})

afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)))

const failure = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result) ? result.failure : undefined

test('rejects a browser send while the terminal owns the thread lock', () => {
  expect(failure(observed.blocked)).toMatchObject({ _tag: 'WorkspaceError', reason: 'Busy' })
  expect(failure(observed.busy)).toMatchObject({ _tag: 'WorkspaceError', reason: 'Busy' })
})

test('keeps one durable input across repeated sends and streams committed work after reconnect', () => {
  expect(observed.initial.timeline).toEqual([])
  expect(observed.accepted).toBe(originalInput)
  expect(observed.repeated).toBe(originalInput)
  expect(observed.receipts).toHaveLength(1)
  expect(observed.active.execution).toBe('Running')

  expect(observed.active.timeline).toContainEqual(
    expect.objectContaining({ _tag: 'Tool', name: 'read', result: 'Completed' }),
  )

  expect(observed.restored.timeline).toEqual(observed.saved.timeline)

  expect(
    observed.saved.timeline
      .filter((entry) => entry._tag === 'Message')
      .map(({ role, text }) => [role, text]),
  ).toEqual([
    ['User', 'Read the saved note.'],
    ['Assistant', 'Saved the requested answer.'],
  ])
})

test('requires a valid access token inside the WebSocket RPC', () => {
  expect(failure(observed.unauthorized)).toMatchObject({
    _tag: 'WorkspaceError',
    reason: 'Unauthorized',
  })
})
