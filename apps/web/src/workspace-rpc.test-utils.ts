import { WatchBackgroundLog } from '@harness/contracts/background-command'
import type { BackgroundLog, CommandSummary } from '@harness/contracts/background-command'
import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceAccess } from '@harness/contracts/workspace-rpc'
import type {
  ThreadDetail,
  ThreadFrame,
  Workspace,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema, Stream } from 'effect'
import type { HttpClientError } from 'effect/http'
import { HttpClient, HttpClientResponse, HttpServerRequest, HttpServerResponse } from 'effect/http'
import type { Rpc, RpcGroup } from 'effect/rpc'
import { RpcClient, RpcSerialization, RpcServer } from 'effect/rpc'

const watchedThread = Schema.decodeUnknownSync(Schema.Struct({ id: ThreadId }))

const watchedLog = Schema.decodeUnknownSync(WatchBackgroundLog.payloadSchema)

type BackgroundStreams = {
  readonly commands: (id: ThreadId) => Stream.Stream<ReadonlyArray<CommandSummary>>
  readonly log: (id: ThreadId, commandId: number) => Stream.Stream<BackgroundLog>
}

export const workspaceProtocol = (
  workspace: Stream.Stream<Workspace, WorkspaceError>,
  thread: (id: ThreadId) => Stream.Stream<ThreadDetail | ThreadFrame>,
  background?: BackgroundStreams,
) =>
  Layer.effect(
    RpcClient.Protocol,
    RpcClient.Protocol.make((write) =>
      Effect.succeed({
        codecFor: RpcSerialization.json.codecFor,
        supportsAck: false,
        supportsTransferables: false,
        send: (clientId, request) => {
          if (request._tag !== 'Request') {
            return Effect.void
          }

          const send = <A, E>(frames: Stream.Stream<A, E>) =>
            Stream.runForEach(frames, (frame) =>
              write(clientId, { _tag: 'Chunk', requestId: request.id, values: [frame] }),
            )

          switch (request.tag) {
            case 'WatchWorkspace':
              return send(workspace).pipe(
                Effect.catch((error) =>
                  write(clientId, {
                    _tag: 'Exit',
                    requestId: request.id,
                    exit: { _tag: 'Failure', cause: [{ _tag: 'Fail', error }] },
                  }),
                ),
              )
            case 'WatchThread':
              return send(
                thread(watchedThread(request.payload).id).pipe(
                  Stream.map((frame): ThreadFrame =>
                    '_tag' in frame ? frame : { _tag: 'Detail', thread: frame },
                  ),
                ),
              )
            case 'WatchBackgroundCommands':
              return send(
                background?.commands(watchedThread(request.payload).id) ?? Stream.succeed([]),
              )
            case 'WatchBackgroundLog': {
              const { id, commandId } = watchedLog(request.payload)

              return send(background?.log(id, commandId) ?? Stream.empty)
            }
            default:
              return Effect.void
          }
        },
      }),
    ),
  )

export const workspaceHttp = <R extends Rpc.Any>(
  group: RpcGroup.RpcGroup<R>,
  beforeRequest: Effect.Effect<void> = Effect.void,
) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(RpcServer.toHttpEffect(group), (serve) =>
      HttpClient.makeWith<
        HttpClientError.HttpClientError,
        never,
        HttpClientError.HttpClientError,
        never
      >(
        Effect.flatMap((request) =>
          Effect.andThen(beforeRequest, serve).pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromClientRequest(request),
            ),
            Effect.map((response) =>
              HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response)),
            ),
            Effect.scoped,
          ),
        ),
        Effect.succeed,
      ),
    ),
  ).pipe(
    Layer.provide([Layer.succeed(WorkspaceAccess, (next) => next), RpcSerialization.layerJson]),
  )
