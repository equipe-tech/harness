import { basename } from 'node:path'

import { BunHttpServer } from '@effect/platform-bun'
import { GitHubStatus } from '@harness/contracts/github-connection'
import type { EnvironmentId } from '@harness/contracts/ids'
import { attachmentSizeLimit } from '@harness/contracts/input-attachment'
import { channelHeader } from '@harness/contracts/workspace-channel'
import {
  environmentHeader,
  environmentPath,
  legacyWorkspaceScopeHeader,
  WorkspaceEnvironment,
  workspaceEnvironment,
} from '@harness/contracts/workspace-environment'
import {
  WorkspaceAccess,
  WorkspaceError,
  WorkspaceLiveRpc,
  WorkspaceRpc,
  WorkspaceUploadRpc,
  workspaceRpcPath,
  workspaceScopeHeader,
  workspaceSocketPath,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import { ByteSize, Clock, Effect, Layer, Redacted, Schema } from 'effect'
import type { Mac, SecureRandom } from 'effect/crypto'
import { HttpMiddleware, HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { RpcSerialization, RpcServer } from 'effect/rpc'

import {
  mintSession,
  NodeSession,
  pairingCodes,
  pairingLink,
  sessionCrypto,
  sessionKey,
  verifySession,
  workspaceScope,
} from './browser-session.ts'
import type { SessionPurpose } from './browser-session.ts'
import { environmentHttp } from './environment-http.ts'
import { currentGitHubCli, GitHubCliUpdates } from './github-cli-updates.ts'
import { GitHubConnection } from './github-connection.ts'
import { GitHubPreviews } from './github-previews.ts'
import { GitHubRepositories } from './github-repositories.ts'
import { MentionSources } from './mention-sources.ts'
import { NamingStore } from './naming-settings.ts'
import { ProjectCreation } from './project-creation.ts'
import type { ProjectFolders } from './project-folders.ts'
import { ProviderAccounts } from './provider-accounts.ts'
import { PullRequests } from './pull-requests.ts'
import { Rooms } from './rooms.ts'
import { ServerStatusReader } from './server-status.ts'
import { SideChats } from './side-chats.ts'
import { ThreadArchive } from './thread-archive.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadDeletion } from './thread-deletion.ts'
import { ThreadExecution } from './thread-execution.ts'
import { ThreadGroupStore } from './thread-group-store.ts'
import { ThreadLifecycleStore } from './thread-lifecycle.ts'
import { ThreadOrganization } from './thread-organization.ts'
import { UsageHistory } from './usage-history.ts'
import { webAssetResponse } from './web-asset.ts'
import { browserAssets, browserEntries, staticAssets } from './web-assets.ts'
import { WorkerLimitStore } from './worker-limit-settings.ts'
import { workspaceHandlers } from './workspace-handlers.ts'
import { WorkspaceMaintenance } from './workspace-maintenance.ts'
import { WorkspaceMemory } from './workspace-memory.ts'
import type { WorkspaceReader } from './workspace.ts'

const securityHeaders = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; media-src 'self' blob:; img-src 'self' blob: https://avatars.githubusercontent.com; frame-src 'self' blob:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

const visualPagePath = '/visual-page'

const visualPageHeaders = {
  ...securityHeaders,
  'Cache-Control': 'no-cache',
  'Content-Security-Policy':
    "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src data:; form-action 'none'; frame-ancestors 'self'; base-uri 'none'",
}

const headers = {
  'Cache-Control': 'no-store',
  ...securityHeaders,
}

const revalidatedAssets = new Set([
  ...browserEntries.map((entry) => `/${entry}.js`),
  ...staticAssets.map((path) => `/${basename(path)}`),
])

const responseHeaders = (method: string, path: string, status: number) => {
  if ((method !== 'GET' && method !== 'HEAD') || (status !== 200 && status !== 304)) {
    return headers
  }

  if (path === visualPagePath) {
    return visualPageHeaders
  }

  if (path.endsWith('.woff2') && revalidatedAssets.has(path)) {
    return { 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*', ...securityHeaders }
  }

  if (path.startsWith('/chunks/')) {
    return { 'Cache-Control': 'public, max-age=31536000, immutable', ...securityHeaders }
  }

  if (revalidatedAssets.has(path)) {
    return { 'Cache-Control': 'no-cache', ...securityHeaders }
  }

  return headers
}

type BrowserAssets = Effect.Success<ReturnType<typeof browserAssets>>

const denied = (status: 401 | 403) => HttpServerResponse.empty({ status, headers })

const sessionPath = '/session'

const pairingPath = '/pairing'

const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n))

const encodeEnvironment = Schema.encodeSync(Schema.fromJsonString(WorkspaceEnvironment))

const browserSessions = (bytes: Uint8Array, url: URL, cli: string, id?: EnvironmentId) =>
  Effect.gen(function* () {
    const key = yield* sessionKey(bytes)
    const crypto = yield* Effect.context<Mac.Mac | SecureRandom.SecureRandom>()
    const codes = pairingCodes()

    const descriptor = id && encodeEnvironment(workspaceEnvironment(id))

    const pairingHeaders = {
      [workspaceScopeHeader]: yield* workspaceScope(key, id),
      ...(descriptor && {
        [environmentHeader]: descriptor,
        [legacyWorkspaceScopeHeader]: yield* workspaceScope(key),
      }),
    }

    const http = yield* environmentHttp(key, id)

    const verify = (session: string) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => verifySession(key, session, now, id)),
        Effect.provideContext(crypto),
      )

    const pair = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const code = yield* Effect.orElseSucceed(request.text, () => '')
      const purpose = yield* codes.redeem(code, yield* monotonicMillis)

      if (!purpose) {
        return denied(401)
      }

      const session = yield* mintSession(key, yield* Clock.currentTimeMillis, id, purpose)

      const fields = purpose === 'Node' ? { [environmentHeader]: descriptor } : pairingHeaders

      return HttpServerResponse.text(session, { headers: fields })
    }).pipe(Effect.provideContext(crypto))

    const link = (purpose: SessionPurpose) =>
      monotonicMillis.pipe(
        Effect.flatMap((now) => codes.mint(now, purpose)),
        Effect.map((code) => pairingLink(url, code)),
        Effect.provideContext(crypto),
      )

    const issue = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const expected = request.headers[environmentHeader]

      if (request.headers.authorization !== cli || (expected !== undefined && expected !== id)) {
        return denied(403)
      }

      return HttpServerResponse.text(yield* link(expected === undefined ? 'Local' : 'Node'))
    })

    return { verify, pair, link: link('Local'), issue, ...http }
  }).pipe(Effect.provide(sessionCrypto))

type BrowserSessions = Effect.Success<ReturnType<typeof browserSessions>>

type Authorize = (authorization: string | undefined) => Effect.Effect<SessionPurpose | undefined>

const scriptRoute = (client: BrowserAssets['scripts'], name: HttpRouter.PathInput) =>
  HttpRouter.add(
    'GET',
    name,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const bundle = yield* client
      const script = bundle.get(`.${request.url.split('?')[0]}`)

      return script === undefined
        ? HttpServerResponse.empty({ status: 404 })
        : webAssetResponse(script, request)
    }),
  )

const pages = (sessions: BrowserSessions | undefined, { scripts, file }: BrowserAssets) => {
  const fileResponse = (path: string) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const asset = yield* file(path)

      return asset === undefined
        ? HttpServerResponse.empty({ status: 404 })
        : webAssetResponse(asset, request)
    })

  return Layer.mergeAll(
    HttpRouter.add('GET', '/', fileResponse('index.html')),
    HttpRouter.add('GET', '/locked', fileResponse('locked.html')),
    HttpRouter.add('GET', visualPagePath, fileResponse('visual-page.html')),
    sessions === undefined
      ? Layer.empty
      : Layer.mergeAll(
          HttpRouter.add('GET', '/pair', fileResponse('pair.html')),
          HttpRouter.add('POST', sessionPath, sessions.pair),
          HttpRouter.add('POST', environmentPath, sessions.identify),
          HttpRouter.add('POST', pairingPath, sessions.issue),
        ),
    ...browserEntries.map((entry) => scriptRoute(scripts, `/${entry}.js`)),
    scriptRoute(scripts, '/chunks/:name'),
    ...staticAssets.map((path) => HttpRouter.add('GET', `/${basename(path)}`, fileResponse(path))),
  )
}

const handshakes = new Set([sessionPath, environmentPath])

const commandBodyLimit = (channel: boolean) => ByteSize.bytes(65_536 + (channel ? 16 : 0))

const trustedOrigin = (
  url: URL,
  { method, headers: incoming }: HttpServerRequest.HttpServerRequest,
) =>
  incoming.host === url.host &&
  ((method !== 'POST' && incoming.upgrade === undefined) || incoming.origin === url.origin)

const requestGuard = (url: URL, authorize: Authorize, sessions?: BrowserSessions) => {
  const dispatch = sessions?.dispatch ?? (() => Effect.succeed(denied(401)))

  return HttpRouter.middleware(
    (next) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const { headers: incoming } = request
        const destination = new URL(request.originalUrl, url)
        const path = destination.pathname
        const channel = request.method === 'POST' && incoming[channelHeader] !== undefined

        if (!trustedOrigin(url, request)) {
          return denied(403)
        }

        if (
          request.method === 'POST' &&
          !channel &&
          !handshakes.has(path) &&
          !(yield* authorize(incoming.authorization))
        ) {
          return denied(401)
        }

        const handler = channel ? dispatch(next, destination) : next

        const response = yield* request.method === 'POST' && path !== workspaceUploadPath
          ? handler.pipe(
              Effect.provideService(HttpServerRequest.MaxBodySize, commandBodyLimit(channel)),
            )
          : handler

        return HttpServerResponse.setHeaders(
          response,
          responseHeaders(request.method, path, response.status),
        )
      }),
    { global: true },
  )
}

type ServeOptions = {
  readonly port: number
  readonly environmentId?: EnvironmentId
  readonly token?: Redacted.Redacted<string>
  readonly sessionKey?: Uint8Array
  readonly workspace: Layer.Layer<WorkspaceReader>
  readonly folders: Layer.Layer<ProjectFolders>
  readonly naming?: Layer.Layer<NamingStore>
  readonly memory?: Layer.Layer<WorkspaceMemory>
  readonly lifecycle?: Layer.Layer<ThreadLifecycleStore, never, ThreadExecution | PullRequests>
  readonly threadGroups?: Layer.Layer<ThreadGroupStore>
  readonly rooms?: Layer.Layer<Rooms>
  readonly workerLimit?: Layer.Layer<WorkerLimitStore>
  readonly sources?: Layer.Layer<MentionSources>
  readonly execution?: Layer.Layer<ThreadExecution>
  readonly status?: Layer.Layer<ServerStatusReader, never, ThreadExecution>
  readonly creation?: Layer.Layer<ThreadCreation, never, ThreadExecution>
  readonly archive?: Layer.Layer<ThreadArchive, never, ThreadExecution>
  readonly maintenance?: Layer.Layer<WorkspaceMaintenance, never, ThreadExecution>
  readonly deletion?: Layer.Layer<ThreadDeletion, never, ThreadExecution>
  readonly sideChats?: Layer.Layer<SideChats, never, ThreadExecution>
  readonly organization?: Layer.Layer<ThreadOrganization>
  readonly accounts?: Layer.Layer<ProviderAccounts>
  readonly github?: Layer.Layer<GitHubConnection>
  readonly gitHubCli?: Layer.Layer<GitHubCliUpdates>
  readonly repositories?: Layer.Layer<GitHubRepositories>
  readonly previews?: Layer.Layer<GitHubPreviews>
  readonly pullRequests?: Layer.Layer<PullRequests, never, ThreadExecution>
  readonly projects?: Layer.Layer<ProjectCreation>
  readonly usageHistory?: Layer.Layer<UsageHistory>
  readonly socket?: string
  readonly loopback?: 'Direct' | 'Forwarded'
}

const commandLayers = (options: ServeOptions, live: boolean) => {
  const choose = <L>(layer: L | undefined, readOnly: L) =>
    live && layer !== undefined ? layer : readOnly

  return {
    execution: choose(options.execution, ThreadExecution.readOnly),
    status: choose(options.status, ServerStatusReader.readOnly),
    creation: choose(options.creation, ThreadCreation.readOnly),
    archive: choose(options.archive, ThreadArchive.readOnly),
    maintenance: choose(options.maintenance, WorkspaceMaintenance.readOnly),
    deletion: choose(options.deletion, ThreadDeletion.readOnly),
    sideChats: choose(options.sideChats, SideChats.readOnly),
    organization: choose(options.organization, ThreadOrganization.readOnly),
    naming: choose(options.naming, NamingStore.readOnly),
    memory: choose(options.memory, WorkspaceMemory.readOnly),
    lifecycle: choose(options.lifecycle, ThreadLifecycleStore.readOnly),
    threadGroups: choose(options.threadGroups, ThreadGroupStore.readOnly),
    rooms: options.rooms ? (live ? options.rooms : Rooms.preview(options.rooms)) : Rooms.readOnly,
    workerLimit: choose(options.workerLimit, WorkerLimitStore.readOnly),
    accounts: choose(options.accounts, ProviderAccounts.readOnly),
    github: options.github ?? GitHubConnection.readOnly(GitHubStatus.cases.SignedOut.make({})),
    gitHubCli: options.gitHubCli ?? GitHubCliUpdates.readOnly(currentGitHubCli),
    repositories:
      options.repositories ?? GitHubRepositories.readOnly({ listedAt: 0, repositories: [] }),
    previews: options.previews ?? GitHubPreviews.readOnly,
    pullRequests: options.pullRequests ?? PullRequests.readOnly(),
    projects: choose(options.projects, ProjectCreation.readOnly),
    usageHistory: options.usageHistory ?? UsageHistory.readOnly,
  }
}

const workspaceListeners = Effect.fnUntraced(function* ({ port, socket, loopback }: ServeOptions) {
  const limits = {
    maxRequestBodySize: Math.ceil((attachmentSizeLimit * 4) / 3) + 64 * 1024,
    websocket: {
      maxPayloadLength: 64 * 1024,
      highWaterMark: 128 * 1024,
      perMessageDeflate: true,
      compressionThreshold: 16 * 1024,
    },
    gracefulShutdownTimeout: '1 second',
  } as const

  if (loopback === 'Forwarded') {
    if (!socket || !port) {
      return yield* Effect.die('Forwarding requires a private socket and a loopback port.')
    }

    return {
      port,
      server: yield* BunHttpServer.make({ unix: socket, ...limits }),
      local: undefined,
    }
  }

  const server = yield* BunHttpServer.make({ hostname: '127.0.0.1', port, ...limits })

  if (server.address._tag === 'UnixPathAddress') {
    return yield* Effect.die('Expected a loopback address')
  }

  const local =
    socket === undefined ? undefined : yield* BunHttpServer.make({ unix: socket, ...limits })

  return { port: server.address.port, server, local }
})

export const serveWorkspace = (options: ServeOptions) =>
  Effect.gen(function* () {
    const { server, port, local } = yield* workspaceListeners(options)
    const url = new URL(`http://127.0.0.1:${port}`)

    const expected =
      options.token === undefined ? undefined : `Bearer ${Redacted.value(options.token)}`

    const sessions =
      expected === undefined || options.sessionKey === undefined
        ? undefined
        : yield* browserSessions(options.sessionKey, url, expected, options.environmentId)

    const authorize: Authorize = (header = '') =>
      expected === undefined || header === expected
        ? Effect.succeed('Local' as const)
        : sessions !== undefined && header.startsWith('Bearer ')
          ? sessions.verify(header.slice('Bearer '.length))
          : Effect.succeed(undefined)

    const authorization = Layer.succeed(WorkspaceAccess, (next, { headers: incoming }) =>
      Effect.flatMap(authorize(incoming.authorization), (purpose) =>
        purpose
          ? Effect.provideService(next, NodeSession, purpose === 'Node')
          : Effect.fail(new WorkspaceError({ reason: 'Unauthorized' })),
      ),
    )

    const live = expected !== undefined && options.execution !== undefined

    const layers = commandLayers(options, live)
    const { execution, creation, archive, deletion, accounts, github, repositories } = layers

    const runtime = workspaceHandlers(live, port, sessions?.prove).pipe(
      Layer.provide([
        layers.status,
        layers.maintenance,
        creation,
        archive,
        deletion,
        layers.sideChats,
        layers.organization,
        layers.naming,
        layers.memory,
        layers.threadGroups,
        layers.rooms,
        layers.workerLimit,
        accounts,
        github,
        layers.gitHubCli,
        repositories,
        layers.previews,
        layers.lifecycle.pipe(Layer.provideMerge(layers.pullRequests)),
        layers.projects,
        layers.usageHistory,
      ]),
      Layer.provideMerge(execution),
      Layer.provide([
        options.workspace,
        options.folders,
        options.sources ?? MentionSources.unavailable,
      ]),
    )

    const rpc = Layer.mergeAll(
      RpcServer.layerHttp({
        group: WorkspaceRpc.omit('UploadAttachment'),
        path: workspaceRpcPath,
        protocol: 'http',
        disableTracing: true,
      }),
      RpcServer.layerHttp({
        group: WorkspaceUploadRpc,
        path: workspaceUploadPath,
        protocol: 'http',
        disableTracing: true,
      }),
      RpcServer.layerHttp({
        group: WorkspaceLiveRpc,
        path: workspaceSocketPath,
        protocol: 'websocket',
        disableTracing: true,
      }),
    ).pipe(Layer.provide([runtime, authorization, RpcSerialization.layerJson]))

    const client = yield* browserAssets()

    const routes = Layer.mergeAll(rpc, pages(sessions, client)).pipe(
      Layer.provide(requestGuard(url, authorize, sessions)),
    )

    const app = yield* HttpRouter.toHttpEffect(routes)

    const untraced = Effect.provideService(HttpMiddleware.TracerDisabledWhen, () => true)

    yield* untraced(server.serve(app))

    if (local) {
      yield* untraced(local.serve(app))
    }

    return { url, pairingLink: sessions?.link }
  })
