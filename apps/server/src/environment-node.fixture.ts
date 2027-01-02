import { join } from 'node:path'

import { ThreadId } from '@harness/contracts/ids'
import { accessTokenFile, serverStateFile } from '@harness/contracts/server-state'
import {
  environmentHeader,
  WorkspaceEnvironment,
  workspaceEnvironment,
} from '@harness/contracts/workspace-environment'
import { WorkspaceError, workspaceScopeHeader } from '@harness/contracts/workspace-rpc'
import {
  makeThreadAuthority,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Exit, FileSystem, Layer, Redacted, Schema, Scope, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http'
import type { HttpClientRequest } from 'effect/http'
import { Socket } from 'effect/socket'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  stubModel,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { workspaceConnection } from '../../web/src/workspace/services/EnvironmentConnection.ts'
import { GitHubStreams } from '../../web/src/workspace/services/GitHubStreams.ts'
import {
  ThreadWatch,
  WorkspaceClient,
  WorkspaceWatch,
} from '../../web/src/workspace/services/WorkspaceClient.ts'
import { loadEnvironmentId } from './environment-identity.ts'
import { currentGitHubCli, GitHubCliUpdates } from './github-cli-updates.ts'
import { previewProjectFolders } from './preview-project-folders.ts'
import { serve } from './scenario.test-utils.ts'
import { ServerStatusReader } from './server-status.ts'
import { serveWorkspace } from './server.ts'
import { ThreadExecution } from './thread-execution.ts'
import { WorkerLimitStore } from './worker-limit-settings.ts'
import { localWorkspace } from './workspace.ts'

export const id = ThreadId.make('same-thread')
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(WorkspaceEnvironment))

export const node = Effect.fnUntraced(function* (
  name: string,
  key: Uint8Array,
  listener?: { socket: string; token: Redacted.Redacted<string> },
  beforeReply: Effect.Effect<void> = Effect.void,
) {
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
    [
      () =>
        Stream.concat(
          Stream.fromEffectDrain(beforeReply),
          Stream.make(assistantText(name), responseEnded()),
        ),
    ],
    [{ ...stubModel, imageInput: true, imageRequestByteLimit: 1024 }],
  )

  const execution = yield* serve(database, provider)

  const { url, pairingLink } = yield* serveWorkspace({
    environmentId,
    port: 0,
    token: Redacted.make(crypto.randomUUID()),
    ...listener,
    sessionKey: key,
    workspace: localWorkspace(database, execution.authority),
    folders: previewProjectFolders,
    execution: Layer.succeed(ThreadExecution, execution),
    gitHubCli: Layer.succeed(GitHubCliUpdates, {
      status: Effect.succeed(currentGitHubCli),
      update: Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
    }),
    workerLimit: Layer.succeed(WorkerLimitStore, {
      get: Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
      set: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
    }),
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
    working: execution.working,
  }
})

type Endpoint = Effect.Success<ReturnType<typeof node>>['target']

export const connect = Effect.fnUntraced(function* (
  target: Endpoint,
  intercept?: (path: string, reply: Response) => Response,
  socketOrigin: string = target.origin,
  replace?: (request: HttpClientRequest.HttpClientRequest) => Response | undefined,
) {
  const scope = yield* Scope.fork(yield* Effect.scope)
  const requests: Array<{ path: string; credential: boolean; body: string }> = []
  const sockets: Array<WebSocket> = []
  const frames: Array<Array<string>> = []
  let blocked = false
  let locked = false

  const socket = Layer.succeed(Socket.WebSocketConstructor, (address) => {
    const url = new URL(address)

    url.host = new URL(socketOrigin).host

    const ws = new WebSocket(url, { headers: { origin: socketOrigin } })
    const send = ws.send.bind(ws)
    const sent: Array<string> = []

    frames.push(sent)

    ws.send = (message) => {
      sent.push(String(message))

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
            body:
              request.body._tag === 'Uint8Array'
                ? new TextDecoder().decode(request.body.body)
                : request.body._tag,
          })

          const replacement = replace?.(request)

          if (replacement) {
            return HttpClientResponse.fromWeb(request, replacement)
          }

          const response = yield* send

          if (!intercept) {
            return response
          }

          const body = yield* response.arrayBuffer

          return HttpClientResponse.fromWeb(
            request,
            intercept(
              path,
              new Response(body, {
                headers: response.headers,
                status: response.status,
              }),
            ),
          )
        }),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

  const transport = workspaceConnection(
    target,
    () => {
      locked = true
    },
    () => {
      blocked = true
    },
  ).pipe(Layer.provide([http, socket]))

  const context = yield* Layer.buildWithScope(
    WorkspaceClient.layer.pipe(Layer.provideMerge(transport)),
    scope,
  )

  return {
    context,
    rpc: Context.get(context, WorkspaceClient),
    watch: Context.get(context, ThreadWatch),
    workspace: Context.get(context, WorkspaceWatch),
    close: Scope.close(scope, Exit.void),
    locked: () => locked,
    blocked: () => blocked,
    update: Context.get(context, GitHubStreams).update,
    requests,
    sockets,
    frames,
  }
})

export const startPublishedNode = Effect.fnUntraced(function* (
  database: string,
  sessionKey: Uint8Array,
  services?: Pick<
    Parameters<typeof serveWorkspace>[0],
    'workspace' | 'folders' | 'execution' | 'creation' | 'github' | 'repositories'
  >,
) {
  const fs = yield* FileSystem.FileSystem
  const scope = yield* Scope.fork(yield* Effect.scope)
  const close = Scope.close(scope, Exit.void)

  const directory = yield* fs
    .makeTempDirectoryScoped({ directory: '/tmp', prefix: 'listener-' })
    .pipe(Scope.provide(scope))

  const socket = join(directory, 'server.sock')
  const token = Redacted.make(crypto.randomUUID())
  const environmentId = yield* loadEnvironmentId(database)
  const environment = workspaceEnvironment(environmentId)

  const { url } = yield* serveWorkspace({
    port: 0,
    socket,
    token,
    environmentId,
    sessionKey,
    workspace: localWorkspace(database, yield* makeThreadAuthority),
    folders: previewProjectFolders,
    execution: ThreadExecution.readOnly,
    ...services,
    status: ServerStatusReader.layer(
      'Foreground',
      Effect.succeed({ pid: 0, startup: 'Disabled' }),
      () => undefined,
    ),
  }).pipe(Scope.provide(scope))

  const state = { socket, pid: process.pid, url: url.origin, environment }

  yield* fs.writeFileString(serverStateFile(database), JSON.stringify(state), { mode: 0o600 })

  yield* fs.writeFileString(accessTokenFile(database), Redacted.value(token), { mode: 0o600 })

  return { close, id: environmentId, state }
})
