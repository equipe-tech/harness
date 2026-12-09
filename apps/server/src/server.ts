import { BunHttpServer } from '@effect/platform-bun'
import { GitHubStatus } from '@harness/contracts/github-connection'
import { attachmentSizeLimit } from '@harness/contracts/input-attachment'
import {
  WorkspaceLiveRpc,
  WorkspaceRpc,
  WorkspaceUploadRpc,
  workspaceRpcPath,
  workspaceSocketPath,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import { ByteSize, Clock, Effect, Layer, Redacted } from 'effect'
import type { Mac } from 'effect/crypto'
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { RpcSerialization, RpcServer } from 'effect/rpc'

import {
  mintSessionCookie,
  pairingRedemptions,
  sessionCrypto,
  sessionKey,
  sessionLifetime,
  verifySessionCookie,
} from './browser-session.ts'
import { GitHubConnection } from './github-connection.ts'
import { MentionSources } from './mention-sources.ts'
import type { ProjectFolders } from './project-folders.ts'
import { ProviderAccounts } from './provider-accounts.ts'
import { ThreadArchive } from './thread-archive.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadDeletion } from './thread-deletion.ts'
import { ThreadExecution } from './thread-execution.ts'
import { workspaceHandlers } from './workspace-handlers.ts'
import type { WorkspaceReader } from './workspace.ts'

const web = new URL('../../web/', import.meta.url)

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

const fileResponse = (path: string) =>
  Effect.sync(() => HttpServerResponse.fromWeb(new Response(Bun.file(new URL(path, web)))))

const denied = (status: 401 | 403) => HttpServerResponse.empty({ status, headers })

const browserClient = Effect.promise(() =>
  Bun.build({
    entrypoints: [Bun.fileURLToPath(new URL('src/main.ts', web))],
    target: 'browser',
    minify: true,
  }),
).pipe(Effect.map(({ outputs: [script] }) => script))

type Authorize = (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<boolean>

type ServerAccess = {
  readonly token: Redacted.Redacted<string>
  readonly sessionKey: Uint8Array
}

const sessionPath = '/session'

const browserAccess = (access: ServerAccess, url: URL) =>
  Effect.gen(function* () {
    const key = yield* sessionKey(access.sessionKey)
    const crypto = yield* Effect.context<Mac.Mac>()
    const bearer = `Bearer ${Redacted.value(access.token)}`
    const cookie = `harness-session-${url.port}`
    const redeem = pairingRedemptions(key, yield* Clock.currentTimeMillis)

    const authorize: Authorize = (request) =>
      request.headers.authorization === bearer
        ? Effect.succeed(true)
        : Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => verifySessionCookie(key, request.cookies[cookie] ?? '', now)),
            Effect.provideContext(crypto),
          )

    const pair = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const token = yield* Effect.orElseSucceed(request.text, () => '')
      const now = yield* Clock.currentTimeMillis

      if (!(yield* redeem(token, now))) {
        return denied(401)
      }

      return yield* HttpServerResponse.setCookie(
        HttpServerResponse.empty({ status: 204 }),
        cookie,
        yield* mintSessionCookie(key, now),
        { httpOnly: true, sameSite: 'strict', path: '/', maxAge: sessionLifetime },
      )
    }).pipe(Effect.orDie, Effect.provideContext(crypto))

    return { authorize, pair }
  }).pipe(Effect.provide(sessionCrypto))

type Pairing = Effect.Success<ReturnType<typeof browserAccess>>['pair']

const pages = (authorize: Authorize, pair: Pairing | undefined, client: typeof browserClient) =>
  Layer.mergeAll(
    HttpRouter.add('GET', '/', (request) =>
      Effect.flatMap(authorize(request), (signedIn) =>
        fileResponse(signedIn ? 'index.html' : 'locked.html'),
      ),
    ),
    HttpRouter.add('GET', sessionPath, (request) =>
      Effect.map(authorize(request), (signedIn) =>
        signedIn ? HttpServerResponse.empty({ status: 204 }) : denied(401),
      ),
    ),
    pair === undefined
      ? Layer.empty
      : Layer.mergeAll(
          HttpRouter.add('GET', '/pair', fileResponse('pair.html')),
          HttpRouter.add('POST', sessionPath, pair),
        ),
    HttpRouter.add(
      'GET',
      '/main.js',
      Effect.map(client, (script) =>
        script === undefined
          ? HttpServerResponse.empty({ status: 500 })
          : HttpServerResponse.fromWeb(new Response(script)),
      ),
    ),
    HttpRouter.add('GET', '/tokens.css', fileResponse('src/tokens.css')),
    HttpRouter.add('GET', '/styles.css', fileResponse('src/styles.css')),
    HttpRouter.add('GET', '/geist.woff2', fileResponse('assets/geist.woff2')),
    HttpRouter.add('GET', '/geist-mono.woff2', fileResponse('assets/geist-mono.woff2')),
    HttpRouter.add('GET', '/grain.svg', fileResponse('assets/grain.svg')),
  )

const requiredChecks = (request: HttpServerRequest.HttpServerRequest, path: string) => {
  const upgrade = request.headers.upgrade !== undefined
  const post = request.method === 'POST'

  return { origin: post || upgrade, access: upgrade || (post && path !== sessionPath) }
}

const requestGuard = (url: URL, authorize: Authorize) =>
  HttpRouter.middleware(
    (next) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const path = new URL(request.originalUrl, url).pathname
        const required = requiredChecks(request, path)

        if (request.headers.host !== url.host) {
          return denied(403)
        }

        if (required.origin && request.headers.origin !== url.origin) {
          return denied(403)
        }

        if (required.access && !(yield* authorize(request))) {
          return denied(401)
        }

        const response =
          request.method === 'POST' && path !== workspaceUploadPath
            ? next.pipe(
                Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(64)),
              )
            : next

        return yield* response.pipe(Effect.map(HttpServerResponse.setHeaders(headers)))
      }),
    { global: true },
  )

type ServeOptions = {
  readonly port: number
  readonly access?: ServerAccess
  readonly workspace: Layer.Layer<WorkspaceReader>
  readonly folders: Layer.Layer<ProjectFolders>
  readonly sources?: Layer.Layer<MentionSources>
  readonly execution?: Layer.Layer<ThreadExecution>
  readonly creation?: Layer.Layer<ThreadCreation, never, ThreadExecution>
  readonly archive?: Layer.Layer<ThreadArchive, never, ThreadExecution>
  readonly deletion?: Layer.Layer<ThreadDeletion, never, ThreadExecution>
  readonly accounts?: Layer.Layer<ProviderAccounts>
  readonly github?: Layer.Layer<GitHubConnection>
  readonly socket?: string
}

const commandLayers = (options: ServeOptions, live: boolean) => {
  const choose = <L>(layer: L | undefined, readOnly: L) =>
    live && layer !== undefined ? layer : readOnly

  return {
    execution: choose(options.execution, ThreadExecution.readOnly),
    creation: choose(options.creation, ThreadCreation.readOnly),
    archive: choose(options.archive, ThreadArchive.readOnly),
    deletion: choose(options.deletion, ThreadDeletion.readOnly),
    accounts: choose(options.accounts, ProviderAccounts.readOnly),
    github: options.github ?? GitHubConnection.readOnly(GitHubStatus.cases.SignedOut.make({})),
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

    const access =
      options.access === undefined ? undefined : yield* browserAccess(options.access, url)

    const authorize: Authorize = access?.authorize ?? (() => Effect.succeed(true))

    const live = access !== undefined && options.execution !== undefined

    const { execution, creation, archive, deletion, accounts, github } = commandLayers(
      options,
      live,
    )

    const runtime = workspaceHandlers(live).pipe(
      Layer.provide([creation, archive, deletion, accounts, github]),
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
    ).pipe(Layer.provide([runtime, RpcSerialization.layerJson]))

    const client = yield* Effect.cached(browserClient)

    const routes = Layer.mergeAll(rpc, pages(authorize, access?.pair, client)).pipe(
      Layer.provide(requestGuard(url, authorize)),
    )

    const app = yield* HttpRouter.toHttpEffect(routes)

    yield* server.serve(app)

    if (options.socket !== undefined) {
      const local = yield* BunHttpServer.make({ unix: options.socket, ...limits })

      yield* local.serve(app)
    }

    return { url }
  })
