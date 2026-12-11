import { dirname } from 'node:path'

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
import {
  readPrivateFile,
  requirePrivateDirectory,
  UntrustedServerFile,
} from '@harness/server/private-file'
import { canonicalDatabase } from '@harness/thread-runtime/thread-runtime'
import { Context, Data, Effect, FileSystem, Layer, Option, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { Socket } from 'effect/socket'

import { CommandError, reportError } from './terminal-output.ts'

class ServerNotRunning extends Data.TaggedError('ServerNotRunning') {}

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

export const serverFileErrors = {
  UntrustedServerFile: (error: UntrustedServerFile) =>
    Effect.sync(() => reportError(error.message)),
  ServerNotRunning: () =>
    Effect.sync(() =>
      reportError('The Harness server is not running. Start it with `harness server`.'),
    ),
}

const localServer = Effect.gen(function* () {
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

export const requestPairingLink = Effect.gen(function* () {
  const { url, http } = yield* localServer

  return yield* HttpClient.post(new URL('/pairing', url)).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.provide(http),
  )
}).pipe(
  Effect.mapError((error) =>
    error._tag === 'UntrustedServerFile' ? error : new ServerNotRunning(),
  ),
)

const connect = Effect.gen(function* () {
  const { url, socket, authorization, http } = yield* localServer

  const protocol = (path: string) =>
    RpcClient.layerProtocolHttp({ url: new URL(path, url).href }).pipe(
      Layer.provide([http, RpcSerialization.layerJson]),
    )

  const live = RpcClient.layerProtocolSocket().pipe(
    Layer.provide([
      RpcSerialization.layerJson,
      Socket.layerWebSocket(`ws+unix://${socket}:${workspaceSocketPath}`, {
        headers: { origin: url.origin, host: url.host },
      }).pipe(Layer.provide(BunSocket.layerWebSocketConstructor)),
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
        Effect.map(RpcClient.make(WorkspaceLiveRpc), (rpc) =>
          rpc.FollowThread(request, { headers: { authorization } }),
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
  InvalidAccount: 'The account is no longer connected to the provider of the model.',
  InvalidInput: 'The Harness server rejected the input.',
  InvalidAttachmentType: 'Attach a PNG, JPEG, GIF, or WebP image.',
  AttachmentTooLarge: 'An image exceeds the 5 MiB attachment limit.',
  TooManyAttachments: 'Too many attachments for one input.',
  UnknownAttachment: 'Could not access the attachment store.',
  ImageInputUnsupported: 'The selected model does not support image input.',
  QuestionAttachmentsUnsupported: 'Answer the pending question without attachments.',
  ReadOnly: 'The Harness server is read-only.',
  UncommittedChanges: 'The project has uncommitted changes.',
  BranchNameConflict: 'An existing branch conflicts with the requested worktree branch name.',
  WorkerThread: 'A worker thread takes input only from its coordinator.',
  Archived: 'The thread was archived while the message was sent. Send it again.',
  OpenRun: 'The thread has an open run.',
  DeletionChanged: 'The thread changed after the deletion was confirmed.',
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
