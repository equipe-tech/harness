import { BunSocket } from '@effect/platform-bun'
import { sideChatsHeader } from '@harness/contracts/side-chat'
import {
  captainsHeader,
  roomPostsHeader,
  threadNoticesHeader,
  threadRequestsHeader,
  WorkspaceError,
  WorkspaceLiveRpc,
  WorkspaceRpc,
  WorkspaceUploadRpc,
  workspacePingTimeout,
  workspaceRpcPath,
  workspaceSocketPath,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import type { FollowThread } from '@harness/contracts/workspace-rpc'
import { localServer, serverLookupError } from '@harness/server/local-connection'
import type { UntrustedServerFile } from '@harness/server/private-file'
import { Context, Effect, FileSystem, Layer, Option, Stream } from 'effect'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { Socket } from 'effect/socket'

import { CommandError, reportError } from './terminal-output.ts'

export const serverFileErrors = {
  UntrustedServerFile: (error: UntrustedServerFile) =>
    Effect.sync(() => reportError(error.message)),
  ServerNotRunning: () =>
    Effect.sync(() =>
      reportError('The Harness server is not running. Start it with `harness server`.'),
    ),
}

const connect = Effect.gen(function* () {
  const { url, socket, authorization, http, threadSession } = yield* localServer

  const protocol = (path: string) =>
    RpcClient.layerProtocolHttp({ url: new URL(path, url).href }).pipe(
      Layer.provide([http, RpcSerialization.layerJson]),
    )

  const live = RpcClient.layerProtocolSocket({ pingTimeout: workspacePingTimeout }).pipe(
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

  const requests = {
    [threadRequestsHeader]: '1',
    [threadNoticesHeader]: '1',
    [sideChatsHeader]: '1',
    [roomPostsHeader]: '1',
    [captainsHeader]: '1',
  }

  const readThread = (request: Parameters<typeof client.GetThread>[0]) =>
    client.GetThread(request, { headers: requests })

  return {
    ...client,
    ...uploads,
    GetThread: readThread,
    GetThreadSession: threadSession ? client.GetThreadSession : readThread,
    GetThreadOptions: threadSession ? client.GetThreadOptions : () => client.GetNewChat(),
    FollowThread: (request: FollowThread) =>
      Stream.unwrap(
        Effect.map(RpcClient.make(WorkspaceLiveRpc), (rpc) =>
          rpc.FollowThread(request, { headers: { authorization, ...requests } }),
        ),
      ).pipe(Stream.provide(live)),
  }
}).pipe(Effect.mapError(serverLookupError))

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
  WorkingDirectoryMissing: 'The saved working directory is missing. Reconnect it in Harness.',
  RepositoryUnavailable:
    'The project repository is unavailable. Check its location and permissions.',
  WorktreeMissing: 'The worktree is missing. Restore it in Harness before retrying.',
  WorktreeConflict: 'The checkout does not match this thread. Review its location in Harness.',
  RemoteUnavailable: 'Could not fetch the branch. Check the remote and your access.',
  RemoteBranchMissing: 'The original branch is not on the remote. Choose another recovery source.',
  BranchMissing: 'The original branch could not be verified. Choose a recovery source in Harness.',
  PermissionDenied: 'The server cannot access this checkout. Check its permissions.',
  InsufficientDiskSpace: 'Free disk space on the server and retry.',
  ModelUnavailable: 'The saved model is unavailable. Choose a different model.',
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
  RemoteMissing: 'No Git remote of the project points to the repository of the branch.',
  WorkerThread: 'A worker thread takes input only from its coordinator.',
  Archived: 'The thread was archived while the message was sent. Send it again.',
  OpenRun: 'The thread has an open run.',
  InheritorOpenRun: 'A thread opened from one of its side chats is still working.',
  DeletionChanged: 'The thread changed after the deletion was confirmed.',
  ServerOutdated: 'The Harness server is older than this client. Update it and retry.',
  CaptainChanged: 'The captain of the project changed. Check it in Harness and retry.',
  CaptainHasWork: 'The captain has open work. Cancel or discard it in Harness first.',
  StandingOrdersChanged: 'The standing orders changed. Read them again and retry.',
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
  (error.reason === 'InvalidSettings' || error.reason === 'WorkingDirectoryMissing') &&
  cwd !== undefined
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
