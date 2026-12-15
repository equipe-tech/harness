import type { BackgroundLog, CommandSummary } from '@harness/contracts/background-command'
import type { GitHubSignIn } from '@harness/contracts/github-connection'
import type { CloneProgress, CloneRepository } from '@harness/contracts/github-repositories'
import type { ThreadId } from '@harness/contracts/ids'
import type { CreateProject, ProjectCreation } from '@harness/contracts/project-creation'
import type { AccountSignIn, ProviderName } from '@harness/contracts/provider-account'
import type { ThreadDetail, ThreadFrame } from '@harness/contracts/workspace-rpc'
import {
  threadMetadataHeader,
  Workspace,
  WorkspaceError,
  WorkspaceLiveRpc,
  WorkspaceRpc,
  WorkspaceUploadRpc,
  workspaceRpcPath,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import { Context, Effect, Equal, Layer, Redacted, Schedule, Schema, Stream } from 'effect'
import { Headers } from 'effect/http'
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

const watchRetry = Schedule.min([
  Schedule.exponential('400 millis'),
  Schedule.spaced('5 seconds'),
]).pipe(
  Schedule.while(({ input }: { readonly input: WorkspaceError }) => input.reason === 'Unavailable'),
)

export const WatchedWorkspace = Schema.Struct({
  ...Workspace.fields,
  reconnecting: Schema.optionalKey(Schema.Literal(true)),
})

const workspaceSnapshot = (previous: Workspace | undefined, next: Workspace) => {
  if (previous === undefined) {
    return next
  }

  const rows = new Map(previous.threads.map((row) => [row.id, row]))

  return {
    ...next,
    threads: next.threads.map((row) => {
      const current = rows.get(row.id)

      return current !== undefined && Equal.equals(current, row) ? current : row
    }),
  }
}

const workspaceSnapshots = (source: Stream.Stream<Workspace, WorkspaceError>) =>
  Stream.suspend(() => {
    let latest: typeof WatchedWorkspace.Type | undefined

    return source.pipe(
      Stream.map((next) => {
        latest = workspaceSnapshot(latest, next)

        return latest
      }),
      Stream.concat(Stream.fail(new WorkspaceError({ reason: 'Unavailable' }))),
      Stream.catch((error) => {
        if (error.reason !== 'Unavailable' || latest === undefined || latest.reconnecting) {
          return Stream.fail(error)
        }

        latest = { ...latest, reconnecting: true }

        return Stream.succeed(latest).pipe(Stream.concat(Stream.fail(error)))
      }),
      Stream.retry(watchRetry),
    )
  })

const threadSnapshot = (previous: ThreadDetail | undefined, next: ThreadDetail) => {
  if (previous?.id !== next.id) {
    return next
  }

  const timeline = next.timeline.map((entry, index) => {
    const current = previous.timeline[index]

    return current !== undefined && Equal.equals(current, entry) ? current : entry
  })

  const unchanged =
    timeline.length === previous.timeline.length &&
    timeline.every((entry, index) => entry === previous.timeline[index])

  return { ...next, timeline: unchanged ? previous.timeline : timeline }
}

export const applyThreadFrame = (thread: ThreadDetail | undefined, frame: ThreadFrame) => {
  if (frame._tag === 'Detail') {
    return threadSnapshot(thread, frame.thread)
  }

  if (thread === undefined) {
    return
  }

  if (frame._tag === 'Metadata') {
    const previous = frame.status === 'Done' ? 'Idle' : 'Done'

    return thread.id === frame.id &&
      thread.sequence === frame.sequence &&
      thread.status === previous
      ? { ...thread, status: frame.status }
      : thread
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
  Stream.Stream<typeof WatchedWorkspace.Type, WorkspaceError>
>()('web/WorkspaceWatch') {}

export class BackgroundWatch extends Context.Service<
  BackgroundWatch,
  {
    readonly commands: (
      id: ThreadId,
    ) => Stream.Stream<ReadonlyArray<CommandSummary>, WorkspaceError>
    readonly log: (id: ThreadId, commandId: number) => Stream.Stream<BackgroundLog, WorkspaceError>
  }
>()('web/BackgroundWatch') {}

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

  return Layer.mergeAll(
    Layer.succeed(BackgroundWatch, {
      commands: (id) =>
        open((client, headers) => client.WatchBackgroundCommands({ id }, { headers })).pipe(
          Stream.retry(watchRetry),
        ),
      log: (id, commandId) =>
        open((client, headers) => client.WatchBackgroundLog({ id, commandId }, { headers })),
    }),
    Layer.succeed(
      WorkspaceWatch,
      workspaceSnapshots(open((client, headers) => client.WatchWorkspace(undefined, { headers }))),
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
      open((client, headers) =>
        client
          .WatchThread(
            { id },
            { headers: Headers.set(Headers.fromInput(headers), threadMetadataHeader, '1') },
          )
          .pipe(
            Stream.scan((): ThreadDetail | undefined => undefined, applyThreadFrame),
            Stream.filter((thread) => thread !== undefined),
          ),
      ).pipe(Stream.retry(watchRetry)),
    ),
  )
}
