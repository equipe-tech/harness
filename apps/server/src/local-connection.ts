import { dirname } from 'node:path'

import {
  accessTokenFile,
  harnessDatabase,
  ServerState,
  serverStateFile,
} from '@harness/contracts/server-state'
import { canonicalDatabase } from '@harness/thread-runtime/thread-runtime'
import { Data, Effect, Layer, Redacted, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'

import { readPrivateFile, requirePrivateDirectory, UntrustedServerFile } from './private-file.ts'

export class ServerNotRunning extends Data.TaggedError('ServerNotRunning') {}

const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerState))

export const localDatabase = Effect.flatMap(harnessDatabase, canonicalDatabase)

const readPrivateText = (path: string) =>
  Effect.map(readPrivateFile(path), (bytes) => new TextDecoder().decode(bytes))

const publishedServer = (database: string) =>
  Effect.gen(function* () {
    const path = serverStateFile(database)
    const { pid, url: address, socket } = yield* decodeState(yield* readPrivateText(path))
    const url = yield* Effect.try(() => new URL(address))

    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
      return yield* new UntrustedServerFile({ path })
    }

    yield* Effect.try(() => process.kill(pid, 0))

    yield* requirePrivateDirectory(dirname(socket))

    return { pid, url, socket }
  }).pipe(
    Effect.mapError((error) =>
      error._tag === 'UntrustedServerFile' ? error : new ServerNotRunning(),
    ),
  )

export const readServerState = (database: string) => Effect.option(publishedServer(database))

export const localServer = Effect.gen(function* () {
  const database = yield* localDatabase
  const { url, socket } = yield* publishedServer(database)
  const token = yield* readPrivateText(accessTokenFile(database))
  const authorization = `Bearer ${token.trim()}`
  const transport: BunFetchRequestInit = { unix: socket, redirect: 'error' }

  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      client.pipe(
        HttpClient.transformResponse(Effect.provideService(FetchHttpClient.RequestInit, transport)),
        HttpClient.mapRequest(HttpClientRequest.setHeaders({ origin: url.origin, authorization })),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

  return { url, socket, authorization, http }
})

export const requestPairing = Effect.gen(function* () {
  const { url, http, socket } = yield* localServer

  const link = yield* HttpClient.post(new URL('/pairing', url)).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.provide(http),
  )

  if (URL.parse(link)?.origin !== url.origin) {
    return yield* new ServerNotRunning()
  }

  return { link: Redacted.make(link), socket }
}).pipe(
  Effect.mapError((error) =>
    error._tag === 'UntrustedServerFile' ? error : new ServerNotRunning(),
  ),
)
