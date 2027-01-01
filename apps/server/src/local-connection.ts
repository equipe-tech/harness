import { dirname } from 'node:path'

import { canonicalDatabase } from '@harness/agent-loop/database-path'
import type { EnvironmentId } from '@harness/contracts/ids'
import {
  accessTokenFile,
  harnessDatabase,
  ServerState,
  serverStateFile,
} from '@harness/contracts/server-state'
import {
  environmentHeader,
  nodeProjectsCapability,
  pairingCapabilityHeader,
} from '@harness/contracts/workspace-environment'
import { Data, Effect, Layer, Redacted, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'

import { readPrivateFile, requirePrivateDirectory, UntrustedServerFile } from './private-file.ts'

export class ServerNotRunning extends Data.TaggedError('ServerNotRunning') {}

class UnsupportedPairing extends Data.TaggedError('UnsupportedPairing') {}

export const serverLookupError = <E extends { readonly _tag: string }>(error: E) =>
  error._tag === 'UntrustedServerFile' ? error : new ServerNotRunning()

const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerState))

export const localDatabase = Effect.flatMap(harnessDatabase, canonicalDatabase)

const readPrivateText = (path: string) =>
  Effect.map(readPrivateFile(path), (bytes) => new TextDecoder().decode(bytes))

export const publishedServer = (database: string) =>
  Effect.gen(function* () {
    const path = serverStateFile(database)
    const state = yield* decodeState(yield* readPrivateText(path))
    const url = yield* Effect.try(() => new URL(state.url))

    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
      return yield* new UntrustedServerFile({ path })
    }

    yield* Effect.try(() => process.kill(state.pid, 0))

    yield* requirePrivateDirectory(dirname(state.socket))

    return { ...state, url }
  }).pipe(Effect.mapError(serverLookupError))

export const readServerState = (database: string) => Effect.option(publishedServer(database))

export const localServer = Effect.gen(function* () {
  const database = yield* localDatabase
  const { url, socket, threadSession } = yield* publishedServer(database)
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

  return { url, socket, authorization, http, threadSession }
})

const pairingAt = (
  expectedSocket?: string,
  expected?: EnvironmentId,
  capability?: typeof nodeProjectsCapability,
) =>
  Effect.gen(function* () {
    const { url, http, socket } = yield* localServer

    if (expectedSocket !== undefined && socket !== expectedSocket) {
      return yield* new ServerNotRunning()
    }

    const response = yield* HttpClient.post(new URL('/pairing', url), {
      headers: { [environmentHeader]: expected, [pairingCapabilityHeader]: capability },
    }).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.provide(http))

    const link = yield* response.text

    if (URL.parse(link)?.origin !== url.origin) {
      return yield* new ServerNotRunning()
    }

    return {
      grant: { link: Redacted.make(link), socket },
      accepted: response.headers[pairingCapabilityHeader],
    }
  }).pipe(Effect.mapError(serverLookupError))

export const requestPairingAt = (socket?: string, expected?: EnvironmentId) =>
  Effect.map(pairingAt(socket, expected), ({ grant }) => grant)

export const requestNodePairingAt = (socket: string, id: EnvironmentId) =>
  Effect.flatMap(pairingAt(socket, id, nodeProjectsCapability), ({ grant, accepted }) =>
    accepted === nodeProjectsCapability
      ? Effect.succeed(grant)
      : Effect.fail(new UnsupportedPairing()),
  )

export const requestPairing = requestPairingAt()
