import { BunSocket } from '@effect/platform-bun'
import {
  accessTokenFile,
  harnessDatabase,
  ServerState,
  serverStateFile,
} from '@harness/contracts/server-state'
import {
  WorkspaceError,
  WorkspaceLiveRpc,
  WorkspaceRpc,
  WorkspaceUploadRpc,
  workspaceRpcPath,
  workspaceSocketPath,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import type { FollowThread } from '@harness/contracts/workspace-rpc'
import { canonicalDatabase } from '@harness/thread-runtime/thread-runtime'
import { Context, Data, Effect, FileSystem, Layer, Option, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { RpcClientDefect, RpcClientError } from 'effect/rpc/RpcClientError'
import { Socket } from 'effect/socket'

import { CommandError } from './terminal-output.ts'

export class ServerNotRunning extends Data.TaggedError('ServerNotRunning') {}

const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerState))

export const localDatabase = Effect.flatMap(harnessDatabase, canonicalDatabase)

export class UntrustedServerFile extends Data.TaggedError('UntrustedServerFile')<{
  readonly path: string
}> {}

const privateFileSize = 4096

const readPrivateFile = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = yield* fs.open(path, { flag: 'r', noFollow: true })
    const info = yield* file.stat
    const user = process.getuid?.()

    if (
      info.type !== 'File' ||
      Number(info.size) > privateFileSize ||
      (info.mode & 0o022) !== 0 ||
      (user !== undefined && Option.getOrUndefined(info.uid) !== user)
    ) {
      return yield* new UntrustedServerFile({ path })
    }

    const bytes = yield* file.readAlloc(privateFileSize)

    return new TextDecoder().decode(Option.getOrElse(bytes, () => new Uint8Array()))
  }).pipe(Effect.scoped)

const publishedServer = (database: string) =>
  Effect.gen(function* () {
    const path = serverStateFile(database)
    const { pid, url: address } = yield* decodeState(yield* readPrivateFile(path))
    const url = yield* Effect.try(() => new URL(address))

    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
      return yield* new UntrustedServerFile({ path })
    }

    yield* Effect.try(() => process.kill(pid, 0))

    return { pid, url }
  }).pipe(
    Effect.mapError((error) =>
      error._tag === 'UntrustedServerFile' ? error : new ServerNotRunning(),
    ),
  )

export const readServerState = (database: string) => Effect.option(publishedServer(database))

const connect = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const database = yield* localDatabase
  const { pid, url } = yield* publishedServer(database)
  const token = yield* readPrivateFile(accessTokenFile(database))
  const authorization = `Bearer ${token.trim()}`

  const serving = publishedServer(database).pipe(
    Effect.filterOrFail(
      (current) => current.pid === pid && current.url.href === url.href,
      () => new ServerNotRunning(),
    ),
    Effect.provideService(FileSystem.FileSystem, fs),
  )

  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      client.pipe(
        HttpClient.transformResponse(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
        ),
        HttpClient.mapRequestEffect((request) =>
          serving.pipe(
            Effect.as(HttpClientRequest.setHeaders(request, { origin: url.origin, authorization })),
            Effect.mapError(
              (cause) =>
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request, cause }),
                }),
            ),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

  const protocol = (path: string) =>
    RpcClient.layerProtocolHttp({ url: new URL(path, url).href }).pipe(
      Layer.provide([http, RpcSerialization.layerJson]),
    )

  const socket = new URL(workspaceSocketPath, url)

  socket.protocol = 'ws:'

  const live = RpcClient.layerProtocolSocket().pipe(
    Layer.provide([
      RpcSerialization.layerJson,
      Socket.layerWebSocket(socket.href, { headers: { origin: url.origin } }).pipe(
        Layer.provide(BunSocket.layerWebSocketConstructor),
      ),
    ]),
  )

  const client = yield* RpcClient.make(WorkspaceRpc.omit('UploadAttachment')).pipe(
    Effect.provide(protocol(workspaceRpcPath)),
  )

  const uploads = yield* RpcClient.make(WorkspaceUploadRpc).pipe(
    Effect.provide(protocol(workspaceUploadPath)),
  )

  return {
    ...client,
    ...uploads,
    FollowThread: (request: FollowThread) =>
      Stream.unwrap(
        serving.pipe(
          Effect.mapError(
            (cause) =>
              new RpcClientError({
                reason: new RpcClientDefect({ message: 'The Harness server stopped.', cause }),
              }),
          ),
          Effect.andThen(RpcClient.make(WorkspaceLiveRpc)),
          Effect.map((rpc) => rpc.FollowThread(request, { headers: { authorization } })),
        ),
      ).pipe(Stream.provide(live)),
  }
}).pipe(
  Effect.mapError((error) =>
    error._tag === 'UntrustedServerFile' ? error : new ServerNotRunning(),
  ),
)

export class ServerClient extends Context.Service<ServerClient, Effect.Success<typeof connect>>()(
  '@harness/cli/ServerClient',
) {
  static readonly layer = Layer.effect(ServerClient, connect)
}

const reasons: Record<WorkspaceError['reason'], string> = {
  Unavailable: 'The Harness server could not complete the request.',
  NotFound: 'The Harness server did not find the thread.',
  Unauthorized: 'The Harness server rejected the access token.',
  Busy: 'The thread is busy with another run.',
  InvalidSettings: 'The Harness server rejected the thread settings.',
  InvalidInput: 'The Harness server rejected the input.',
  InvalidAttachmentType: 'Attach a PNG, JPEG, GIF, or WebP image.',
  AttachmentTooLarge: 'An image exceeds the 5 MiB attachment limit.',
  TooManyAttachments: 'Too many attachments for one input.',
  UnknownAttachment: 'Could not access the attachment store.',
  ImageInputUnsupported: 'The selected model does not support image input.',
  QuestionAttachmentsUnsupported: 'Answer the pending question without attachments.',
  ReadOnly: 'The Harness server is read-only.',
  UncommittedChanges: 'The project has uncommitted changes.',
}

export const workspaceErrorMessage = ({ reason }: Pick<WorkspaceError, 'reason'>) => reasons[reason]

const savedDirectoryMessage = (cwd: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const info = yield* Effect.option(fs.stat(cwd))

    if (Option.isNone(info)) {
      return `Could not access saved working directory ${JSON.stringify(cwd)}.`
    }

    return info.value.type === 'Directory'
      ? undefined
      : `Saved working directory ${JSON.stringify(cwd)} is not a directory.`
  })

export const threadErrorMessage = (error: WorkspaceError, cwd: string | undefined) =>
  error.reason === 'InvalidSettings' && cwd !== undefined
    ? Effect.map(savedDirectoryMessage(cwd), (message) => message ?? workspaceErrorMessage(error))
    : Effect.succeed(workspaceErrorMessage(error))

export const explainThreadErrors =
  (cwd: string | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E | WorkspaceError, R>) =>
    effect.pipe(
      Effect.catchIf(
        (error): error is WorkspaceError => error instanceof WorkspaceError,
        (error) =>
          Effect.flatMap(threadErrorMessage(error, cwd), (message) =>
            Effect.fail(new CommandError({ message })),
          ),
      ),
    )
