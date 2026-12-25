import { BunHttpServer } from '@effect/platform-bun'
import { GitHubStatus } from '@harness/contracts/github-connection'
import { attachmentSizeLimit } from '@harness/contracts/input-attachment'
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
import { ByteSize, Clock, Effect, Layer, Redacted } from 'effect'
import type { Mac, SecureRandom } from 'effect/crypto'
import { HttpMiddleware, HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { RpcSerialization, RpcServer } from 'effect/rpc'

import {
  mintSession,
  pairingCodes,
  pairingLink,
  sessionCrypto,
  sessionKey,
  verifySession,
  workspaceScope,
} from './browser-session.ts'
import { CoordinationStore } from './coordination-settings.ts'
import { GitHubConnection } from './github-connection.ts'
import { GitHubPreviews } from './github-previews.ts'
import { GitHubRepositories } from './github-repositories.ts'
import { MentionSources } from './mention-sources.ts'
import { ProjectCreation } from './project-creation.ts'
import type { ProjectFolders } from './project-folders.ts'
import { ProjectNamingStore } from './project-naming-settings.ts'
import { ProviderAccounts } from './provider-accounts.ts'
import { PullRequests } from './pull-requests.ts'
import { ServerStatusReader } from './server-status.ts'
import { ThreadArchive } from './thread-archive.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadDeletion } from './thread-deletion.ts'
import { ThreadExecution } from './thread-execution.ts'
import { ThreadLifecycleStore } from './thread-lifecycle.ts'
import { ThreadOrganization } from './thread-organization.ts'
import { webAssetResponse } from './web-asset.ts'
import { browserAssets } from './web-assets.ts'
import { workspaceHandlers } from './workspace-handlers.ts'
import { WorkspaceMaintenance } from './workspace-maintenance.ts'
import { WorkspaceMemory } from './workspace-memory.ts'
import type { WorkspaceReader } from './workspace.ts'

const securityHeaders = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; media-src 'self'; img-src 'self' blob: https://avatars.githubusercontent.com; frame-src blob:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

const headers = {
  'Cache-Control': 'no-store',
  ...securityHeaders,
}

const revalidatedAssets = new Set([
  '/main.js',
  '/dither-worker.js',
  '/highlight-worker.js',
  '/tokens.css',
  '/styles.css',
  '/sidebar-drag.css',
  '/sidebar-selection.css',
  '/bulk-threads.css',
  '/inbox.css',
  '/lifecycle-views.css',
  '/lifecycle-actions.css',
  '/completion-policy.css',
  '/mermaid.css',
  '/math.css',
  '/pull-request.css',
  '/message-file.css',
  '/geist.woff2',
  '/geist-mono.woff2',
  '/grain.svg',
  '/favicon.svg',
])

const responseHeaders = (method: string, path: string, status: number) => {
  if ((method !== 'GET' && method !== 'HEAD') || (status !== 200 && status !== 304)) {
    return headers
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

const browserSessions = (bytes: Uint8Array, url: URL) =>
  Effect.gen(function* () {
    const key = yield* sessionKey(bytes)
    const crypto = yield* Effect.context<Mac.Mac | SecureRandom.SecureRandom>()
    const codes = pairingCodes()
    const scope = yield* workspaceScope(key)

    const verify = (session: string) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => verifySession(key, session, now)),
        Effect.provideContext(crypto),
      )

    const pair = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const code = yield* Effect.orElseSucceed(request.text, () => '')

      return (yield* codes.redeem(code, yield* monotonicMillis))
        ? HttpServerResponse.text(yield* mintSession(key, yield* Clock.currentTimeMillis), {
            headers: { [workspaceScopeHeader]: scope },
          })
        : denied(401)
    }).pipe(Effect.provideContext(crypto))

    const link = Effect.flatMap(monotonicMillis, codes.mint).pipe(
      Effect.map((code) => pairingLink(url, code)),
      Effect.provideContext(crypto),
    )

    return { verify, pair, link }
  }).pipe(Effect.provide(sessionCrypto))

type BrowserSessions = Effect.Success<ReturnType<typeof browserSessions>>

type Authorize = (authorization: string | undefined) => Effect.Effect<boolean>

const scriptRoute = (
  client: BrowserAssets['scripts'],
  name: '/main.js' | '/dither-worker.js' | '/highlight-worker.js' | '/chunks/:name',
) =>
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
    sessions === undefined
      ? Layer.empty
      : Layer.mergeAll(
          HttpRouter.add('GET', '/pair', fileResponse('pair.html')),
          HttpRouter.add('POST', sessionPath, sessions.pair),
          HttpRouter.add('POST', pairingPath, Effect.map(sessions.link, HttpServerResponse.text)),
        ),
    scriptRoute(scripts, '/main.js'),
    scriptRoute(scripts, '/dither-worker.js'),
    scriptRoute(scripts, '/highlight-worker.js'),
    scriptRoute(scripts, '/chunks/:name'),
    HttpRouter.add('GET', '/tokens.css', fileResponse('src/tokens.css')),
    HttpRouter.add('GET', '/styles.css', fileResponse('src/styles.css')),
    HttpRouter.add('GET', '/sidebar-drag.css', fileResponse('src/sidebar-drag.css')),
    HttpRouter.add('GET', '/sidebar-selection.css', fileResponse('src/sidebar-selection.css')),
    HttpRouter.add('GET', '/bulk-threads.css', fileResponse('src/bulk-threads.css')),
    HttpRouter.add('GET', '/inbox.css', fileResponse('src/inbox.css')),
    HttpRouter.add('GET', '/lifecycle-views.css', fileResponse('src/lifecycle-views.css')),
    HttpRouter.add('GET', '/lifecycle-actions.css', fileResponse('src/lifecycle-actions.css')),
    HttpRouter.add('GET', '/completion-policy.css', fileResponse('src/completion-policy.css')),
    HttpRouter.add('GET', '/mermaid.css', fileResponse('src/mermaid.css')),
    HttpRouter.add('GET', '/math.css', fileResponse('src/math.css')),
    HttpRouter.add('GET', '/pull-request.css', fileResponse('src/pull-request.css')),
    HttpRouter.add('GET', '/message-file.css', fileResponse('src/message-file.css')),
    HttpRouter.add('GET', '/geist.woff2', fileResponse('assets/geist.woff2')),
    HttpRouter.add('GET', '/geist-mono.woff2', fileResponse('assets/geist-mono.woff2')),
    HttpRouter.add('GET', '/grain.svg', fileResponse('assets/grain.svg')),
    HttpRouter.add('GET', '/favicon.svg', fileResponse('assets/favicon.svg')),
  )
}

const requestGuard = (url: URL, authorize: Authorize) =>
  HttpRouter.middleware(
    (next) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const { headers: incoming } = request
        const path = new URL(request.originalUrl, url).pathname

        if (incoming.host !== url.host) {
          return denied(403)
        }

        if (
          (request.method === 'POST' || incoming.upgrade !== undefined) &&
          incoming.origin !== url.origin
        ) {
          return denied(403)
        }

        if (
          request.method === 'POST' &&
          path !== sessionPath &&
          !(yield* authorize(incoming.authorization))
        ) {
          return denied(401)
        }

        const handler =
          request.method === 'POST' && path !== workspaceUploadPath
            ? next.pipe(
                Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(64)),
              )
            : next

        const response = yield* handler

        return HttpServerResponse.setHeaders(
          response,
          responseHeaders(request.method, path, response.status),
        )
      }),
    { global: true },
  )

type ServeOptions = {
  readonly port: number
  readonly token?: Redacted.Redacted<string>
  readonly sessionKey?: Uint8Array
  readonly workspace: Layer.Layer<WorkspaceReader>
  readonly folders: Layer.Layer<ProjectFolders>
  readonly naming?: Layer.Layer<ProjectNamingStore>
  readonly memory?: Layer.Layer<WorkspaceMemory>
  readonly lifecycle?: Layer.Layer<ThreadLifecycleStore, never, ThreadExecution | PullRequests>
  readonly coordination?: Layer.Layer<CoordinationStore>
  readonly sources?: Layer.Layer<MentionSources>
  readonly execution?: Layer.Layer<ThreadExecution>
  readonly status?: Layer.Layer<ServerStatusReader, never, ThreadExecution>
  readonly creation?: Layer.Layer<ThreadCreation, never, ThreadExecution>
  readonly archive?: Layer.Layer<ThreadArchive, never, ThreadExecution>
  readonly maintenance?: Layer.Layer<WorkspaceMaintenance, never, ThreadExecution>
  readonly deletion?: Layer.Layer<ThreadDeletion, never, ThreadExecution>
  readonly organization?: Layer.Layer<ThreadOrganization>
  readonly accounts?: Layer.Layer<ProviderAccounts>
  readonly github?: Layer.Layer<GitHubConnection>
  readonly repositories?: Layer.Layer<GitHubRepositories>
  readonly previews?: Layer.Layer<GitHubPreviews>
  readonly pullRequests?: Layer.Layer<PullRequests, never, ThreadExecution>
  readonly projects?: Layer.Layer<ProjectCreation>
  readonly socket?: string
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
    organization: choose(options.organization, ThreadOrganization.readOnly),
    naming: choose(options.naming, ProjectNamingStore.readOnly),
    memory: choose(options.memory, WorkspaceMemory.readOnly),
    lifecycle: choose(options.lifecycle, ThreadLifecycleStore.readOnly),
    coordination: choose(options.coordination, CoordinationStore.readOnly),
    accounts: choose(options.accounts, ProviderAccounts.readOnly),
    github: options.github ?? GitHubConnection.readOnly(GitHubStatus.cases.SignedOut.make({})),
    repositories:
      options.repositories ?? GitHubRepositories.readOnly({ listedAt: 0, repositories: [] }),
    previews: options.previews ?? GitHubPreviews.readOnly,
    pullRequests: options.pullRequests ?? PullRequests.readOnly(),
    projects: choose(options.projects, ProjectCreation.readOnly),
  }
}

export const serveWorkspace = (options: ServeOptions) =>
  Effect.gen(function* () {
    const limits = {
      maxRequestBodySize: Math.ceil((attachmentSizeLimit * 4) / 3) + 64 * 1024,
      websocket: { maxPayloadLength: 64 * 1024, highWaterMark: 128 * 1024 },
      gracefulShutdownTimeout: '1 second',
    } as const

    const server = yield* BunHttpServer.make({
      hostname: '127.0.0.1',
      port: options.port,
      ...limits,
    })

    if (server.address._tag === 'UnixPathAddress') {
      return yield* Effect.die('Expected a loopback address')
    }

    const url = new URL(`http://127.0.0.1:${server.address.port}`)

    const expected =
      options.token === undefined ? undefined : `Bearer ${Redacted.value(options.token)}`

    const sessions =
      expected === undefined || options.sessionKey === undefined
        ? undefined
        : yield* browserSessions(options.sessionKey, url)

    const authorize: Authorize = (header = '') =>
      expected === undefined || header === expected
        ? Effect.succeed(true)
        : sessions !== undefined && header.startsWith('Bearer ')
          ? sessions.verify(header.slice('Bearer '.length))
          : Effect.succeed(false)

    const authorization = Layer.succeed(WorkspaceAccess, (next, { headers: incoming }) =>
      Effect.flatMap(authorize(incoming.authorization), (authorized) =>
        authorized ? next : Effect.fail(new WorkspaceError({ reason: 'Unauthorized' })),
      ),
    )

    const live = expected !== undefined && options.execution !== undefined

    const layers = commandLayers(options, live)
    const { execution, creation, archive, deletion, accounts, github, repositories } = layers

    const runtime = workspaceHandlers(live, server.address.port).pipe(
      Layer.provide([
        layers.status,
        layers.maintenance,
        creation,
        archive,
        deletion,
        layers.organization,
        layers.naming,
        layers.memory,
        layers.coordination,
        accounts,
        github,
        repositories,
        layers.previews,
        layers.lifecycle.pipe(Layer.provideMerge(layers.pullRequests)),
        layers.projects,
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
      Layer.provide(requestGuard(url, authorize)),
    )

    const app = yield* HttpRouter.toHttpEffect(routes)

    const untraced = Effect.provideService(HttpMiddleware.TracerDisabledWhen, () => true)

    yield* untraced(server.serve(app))

    if (options.socket !== undefined) {
      const local = yield* BunHttpServer.make({ unix: options.socket, ...limits })

      yield* untraced(local.serve(app))
    }

    return { url, pairingLink: sessions?.link }
  })
