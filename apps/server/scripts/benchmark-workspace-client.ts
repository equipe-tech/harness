import { BunSocket } from '@effect/platform-bun'
import { workspaceSocketPath } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import type { Redacted } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { Socket } from 'effect/socket'

import {
  WorkspaceClient,
  workspaceSocketProtocol,
  workspaceWatches,
} from '../../web/src/workspace/services/WorkspaceClient.ts'

export const benchmarkWatches = (url: URL, token: Redacted.Redacted<string>) => {
  const address = new URL(workspaceSocketPath, url)

  address.protocol = 'ws:'

  const protocol = workspaceSocketProtocol.pipe(
    Layer.provide(
      Socket.layerWebSocket(address.href, { headers: { Origin: url.origin } }).pipe(
        Layer.provide(BunSocket.layerWebSocketConstructor),
      ),
    ),
  )

  return workspaceWatches(protocol, {
    token: () => token,
    lock: () => {
      throw new Error('Benchmark session refused')
    },
  })
}

export const benchmarkClient = (url: URL, token: Redacted.Redacted<string>) => {
  const address = (request: HttpClientRequest.HttpClientRequest) =>
    request.pipe(
      HttpClientRequest.prependUrl(url.origin),
      HttpClientRequest.setHeader('Origin', url.origin),
      HttpClientRequest.bearerToken(token),
    )

  const commands = WorkspaceClient.layer.pipe(
    Layer.updateService(HttpClient.HttpClient, (client) =>
      HttpClient.makeWith(
        (input) => client.postprocess(Effect.map(input, address)),
        client.preprocess,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
  )

  return Layer.merge(commands, benchmarkWatches(url, token))
}
