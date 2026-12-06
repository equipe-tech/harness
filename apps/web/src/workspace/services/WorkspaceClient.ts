import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import {
  WorkspaceError,
  WorkspaceLiveRpc,
  WorkspaceRpc,
  WorkspaceUploadRpc,
  workspaceRpcPath,
  workspaceSocketPath,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Redacted, Schedule, Stream } from 'effect'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { Socket } from 'effect/socket'

import { accessToken } from '../../Access.ts'

const protocol = (url: string) =>
  RpcClient.layerProtocolHttp({ url }).pipe(Layer.provide(RpcSerialization.layerJson))

const connect = Effect.gen(function* () {
  const client = yield* RpcClient.make(WorkspaceRpc.omit('UploadAttachment')).pipe(
    Effect.provide(protocol(workspaceRpcPath)),
  )

  const uploads = yield* RpcClient.make(WorkspaceUploadRpc).pipe(
    Effect.provide(protocol(workspaceUploadPath)),
  )

  return { ...client, ...uploads }
})

type Client = Effect.Success<typeof connect>

export class WorkspaceClient extends Context.Service<WorkspaceClient, Client>()(
  'web/WorkspaceClient',
) {
  static readonly layer = Layer.effect(WorkspaceClient, connect)
}

const socketProtocol = RpcClient.layerProtocolSocket().pipe(
  Layer.provide([
    RpcSerialization.layerJson,
    Socket.layerWebSocket(
      Effect.sync(() => {
        const url = new URL(workspaceSocketPath, location.origin)

        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

        return url.href
      }),
    ).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
  ]),
)

const watchClient = RpcClient.make(WorkspaceLiveRpc)

const watchThread = (id: ThreadId) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* watchClient
      const token = accessToken()

      const headers =
        token === undefined ? undefined : { authorization: `Bearer ${Redacted.value(token)}` }

      return client.WatchThread({ id }, { headers })
    }),
  ).pipe(
    Stream.provide(socketProtocol),
    Stream.retry(Schedule.recurs(3).pipe(Schedule.addDelay(() => Effect.succeed('400 millis')))),
    Stream.mapError(workspaceFailure),
  )

export const workspaceFailure = (error: { readonly _tag: string }) =>
  error instanceof WorkspaceError ? error : new WorkspaceError({ reason: 'Unavailable' })

export class ThreadWatch extends Context.Service<
  ThreadWatch,
  (id: ThreadId) => Stream.Stream<ThreadDetail, WorkspaceError>
>()('web/ThreadWatch') {
  static readonly layer = Layer.succeed(ThreadWatch, watchThread)
}
