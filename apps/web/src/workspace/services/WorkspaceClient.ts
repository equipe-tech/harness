import type { GitHubSignIn } from '@harness/contracts/github-connection'
import type { CloneProgress, CloneRepository } from '@harness/contracts/github-repositories'
import type { ThreadId } from '@harness/contracts/ids'
import type { CreateProject, ProjectCreation } from '@harness/contracts/project-creation'
import type { AccountSignIn, ProviderName } from '@harness/contracts/provider-account'
import type { ThreadDetail, ThreadFrame, Workspace } from '@harness/contracts/workspace-rpc'
import {
  WorkspaceError,
  WorkspaceLiveRpc,
  WorkspaceRpc,
  WorkspaceUploadRpc,
  workspaceRpcPath,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Redacted, Schedule, Stream } from 'effect'
import type { Headers } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'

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

const watchClient = RpcClient.make(WorkspaceLiveRpc)

export const applyThreadFrame = (thread: ThreadDetail | undefined, frame: ThreadFrame) => {
  if (frame._tag === 'Detail') {
    return frame.thread
  }

  if (thread === undefined) {
    return
  }

  const { streaming = '', ...detail } = thread
  const updated = streaming.slice(0, frame.from) + frame.text

  return updated === '' ? detail : { ...detail, streaming: updated }
}

export const workspaceFailure = (error: { readonly _tag: string }) =>
  error instanceof WorkspaceError ? error : new WorkspaceError({ reason: 'Unavailable' })

export class ThreadWatch extends Context.Service<
  ThreadWatch,
  (id: ThreadId) => Stream.Stream<ThreadDetail, WorkspaceError>
>()('web/ThreadWatch') {}

export class WorkspaceWatch extends Context.Service<
  WorkspaceWatch,
  Stream.Stream<Workspace, WorkspaceError>
>()('web/WorkspaceWatch') {}

export class AccountSignInStream extends Context.Service<
  AccountSignInStream,
  (provider: ProviderName) => Stream.Stream<AccountSignIn, WorkspaceError>
>()('web/AccountSignInStream') {}

export class GitHubSignInStream extends Context.Service<
  GitHubSignInStream,
  Stream.Stream<GitHubSignIn, WorkspaceError>
>()('web/GitHubSignInStream') {}

export class CloneRepositoryStream extends Context.Service<
  CloneRepositoryStream,
  (request: CloneRepository) => Stream.Stream<CloneProgress, WorkspaceError>
>()('web/CloneRepositoryStream') {}

export class CreateProjectStream extends Context.Service<
  CreateProjectStream,
  (request: CreateProject) => Stream.Stream<ProjectCreation, WorkspaceError>
>()('web/CreateProjectStream') {}

export const workspaceWatches = (
  socketProtocol: Layer.Layer<RpcClient.Protocol>,
  access: {
    readonly token: () => Redacted.Redacted<string> | undefined
    readonly lock: () => void
  },
) => {
  const open = <A, E extends { readonly _tag: string }>(
    request: (
      client: Effect.Success<typeof watchClient>,
      headers: Headers.Input | undefined,
    ) => Stream.Stream<A, E>,
  ) =>
    Stream.unwrap(
      Effect.map(watchClient, (client) => {
        const token = access.token()

        const headers =
          token === undefined ? undefined : { authorization: `Bearer ${Redacted.value(token)}` }

        return request(client, headers)
      }),
    ).pipe(
      Stream.provide(socketProtocol),
      Stream.mapError(workspaceFailure),
      Stream.tapError(({ reason }) =>
        reason === 'Unauthorized' ? Effect.sync(access.lock) : Effect.void,
      ),
    )

  const watch = <A, E extends { readonly _tag: string }>(
    request: (
      client: Effect.Success<typeof watchClient>,
      headers: Headers.Input | undefined,
    ) => Stream.Stream<A, E>,
  ) =>
    open(request).pipe(
      Stream.retry(
        Schedule.min([Schedule.exponential('400 millis'), Schedule.spaced('5 seconds')]).pipe(
          Schedule.while(
            ({ input }: { readonly input: WorkspaceError }) => input.reason === 'Unavailable',
          ),
        ),
      ),
    )

  return Layer.mergeAll(
    Layer.succeed(
      WorkspaceWatch,
      watch((client, headers) => client.WatchWorkspace(undefined, { headers })),
    ),
    Layer.succeed(AccountSignInStream, (provider) =>
      open((client, headers) => client.AddAccount({ provider }, { headers })),
    ),
    Layer.succeed(
      GitHubSignInStream,
      open((client, headers) => client.ConnectGitHub(undefined, { headers })),
    ),
    Layer.succeed(CloneRepositoryStream, (request) =>
      open((client, headers) => client.CloneRepository(request, { headers })),
    ),
    Layer.succeed(CreateProjectStream, (request) =>
      open((client, headers) => client.CreateProject(request, { headers })),
    ),
    Layer.succeed(ThreadWatch, (id) =>
      watch((client, headers) =>
        client.WatchThread({ id }, { headers }).pipe(
          Stream.scan((): ThreadDetail | undefined => undefined, applyThreadFrame),
          Stream.filter((thread) => thread !== undefined),
        ),
      ),
    ),
  )
}
