import { BunSocket } from '@effect/platform-bun'
import { WorkspaceLiveRpc, workspaceSocketPath } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'
import type { Redacted } from 'effect'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { Socket } from 'effect/socket'

const socketClient = RpcClient.make(WorkspaceLiveRpc)

export const serverAccess = (token: Redacted.Redacted<string>) => ({
  token,
  sessionKey: crypto.getRandomValues(new Uint8Array(32)),
})

export const workspaceStream = <A, E>(
  url: URL,
  watch: (client: Effect.Success<typeof socketClient>) => Stream.Stream<A, E>,
  headers: Readonly<Record<string, string>> = {},
): Stream.Stream<A, E> => {
  const address = new URL(workspaceSocketPath, url)

  address.protocol = 'ws:'

  return Stream.unwrap(Effect.map(socketClient, watch)).pipe(
    Stream.provide(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide([
          RpcSerialization.layerJson,
          Socket.layerWebSocket(address.href, { headers: { Origin: url.origin, ...headers } }).pipe(
            Layer.provide(BunSocket.layerWebSocketConstructor),
          ),
        ]),
      ),
    ),
  )
}
