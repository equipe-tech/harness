import { BunHttpServer } from '@effect/platform-bun'
import {
  WorkspaceAccess,
  WorkspaceError,
  WorkspaceRpc,
  workspaceRpcPath,
  workspaceSocketPath,
} from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Redacted } from 'effect'
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { RpcSerialization, RpcServer } from 'effect/rpc'

import { ThreadExecution } from './thread-execution.ts'
import type { WorkspaceReader } from './workspace.ts'
import { workspaceHandlers } from './workspace.ts'

const web = new URL('../../web/', import.meta.url)

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

const fileResponse = (path: string) =>
  Effect.sync(() => HttpServerResponse.fromWeb(new Response(Bun.file(new URL(path, web)))))

const denied = (status: 401 | 403) => HttpServerResponse.empty({ status, headers })

const pages = (preview: boolean) =>
  Layer.mergeAll(
    HttpRouter.add('GET', '/', fileResponse(preview ? 'index.html' : 'access.html')),
    HttpRouter.add('GET', '/app', fileResponse('index.html')),
    HttpRouter.add('POST', '/session', HttpServerResponse.empty({ status: 204 })),
    HttpRouter.add('GET', '/main.js', fileResponse('dist/main.js')),
    HttpRouter.add('GET', '/styles.css', fileResponse('src/styles.css')),
    HttpRouter.add('GET', '/geist.woff2', fileResponse('assets/geist.woff2')),
    HttpRouter.add('GET', '/geist-mono.woff2', fileResponse('assets/geist-mono.woff2')),
  )

const requestGuard = (url: URL, expected: string | undefined) =>
  HttpRouter.middleware(
    (next) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const { headers: incoming } = request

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
          expected !== undefined &&
          incoming.authorization !== expected
        ) {
          return denied(401)
        }

        return yield* next.pipe(Effect.map(HttpServerResponse.setHeaders(headers)))
      }),
    { global: true },
  )

export const serveWorkspace = (options: {
  readonly port: number
  readonly token?: Redacted.Redacted<string>
  readonly workspace: Layer.Layer<WorkspaceReader>
  readonly execution?: Layer.Layer<ThreadExecution>
}) =>
  Effect.gen(function* () {
    const server = yield* BunHttpServer.make({
      hostname: '127.0.0.1',
      port: options.port,
      maxRequestBodySize: 64 * 1024,
      websocket: { maxPayloadLength: 64 * 1024, highWaterMark: 128 * 1024 },
      gracefulShutdownTimeout: '1 second',
    })

    if (server.address._tag === 'UnixPathAddress') {
      return yield* Effect.die('Expected a loopback address')
    }

    const url = new URL(`http://127.0.0.1:${server.address.port}`)

    const expected =
      options.token === undefined ? undefined : `Bearer ${Redacted.value(options.token)}`

    const authorization = Layer.succeed(WorkspaceAccess, (next, { headers: incoming }) =>
      expected === undefined || incoming.authorization === expected
        ? next
        : Effect.fail(new WorkspaceError({ reason: 'Unauthorized' })),
    )

    const runtime = workspaceHandlers.pipe(
      Layer.provide([
        options.workspace,
        expected === undefined
          ? ThreadExecution.readOnly
          : (options.execution ?? ThreadExecution.readOnly),
      ]),
    )

    const rpc = Layer.mergeAll(
      RpcServer.layerHttp({
        group: WorkspaceRpc.omit('WatchThread'),
        path: workspaceRpcPath,
        protocol: 'http',
        disableTracing: true,
      }),
      RpcServer.layerHttp({
        group: WorkspaceRpc.omit('GetWorkspace', 'GetThread', 'SubmitThreadInput'),
        path: workspaceSocketPath,
        protocol: 'websocket',
        disableTracing: true,
      }),
    ).pipe(Layer.provide([runtime, authorization, RpcSerialization.layerJson]))

    const routes = Layer.mergeAll(rpc, pages(expected === undefined)).pipe(
      Layer.provide(requestGuard(url, expected)),
    )

    yield* Layer.build(
      HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provide(Layer.succeed(HttpServer.HttpServer, server)),
      ),
    )

    return { url }
  })
