import type { BackgroundLog, CommandSummary } from '@harness/contracts/background-command'
import type { GitHubSignIn } from '@harness/contracts/github-connection'
import type { CloneProgress, CloneRepository } from '@harness/contracts/github-repositories'
import type { ThreadId } from '@harness/contracts/ids'
import type { CreateProject, ProjectCreation } from '@harness/contracts/project-creation'
import type { AccountSignIn, ProviderName } from '@harness/contracts/provider-account'
import type { ThreadFrame } from '@harness/contracts/workspace-rpc'
import {
  ThreadDetail,
  threadMetadataHeader,
  Workspace,
  WorkspaceError,
  WorkspaceLiveRpc,
  WorkspaceRpc,
  WorkspaceUploadRpc,
  workspacePingTimeout,
  workspaceRpcPath,
  workspaceSyncHeader,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import { confirmWorkspaceFrame, workspaceResumeHeader } from '@harness/contracts/workspace-sync'
import type { WireWorkspace, WorkspaceState } from '@harness/contracts/workspace-sync'
import {
  Clock,
  Context,
  Duration,
  Effect,
  Equal,
  Layer,
  Redacted,
  Schedule,
  Schema,
  Stream,
} from 'effect'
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

type OpenWatch = <A, E extends { readonly _tag: string }>(
  request: (
    client: Effect.Success<typeof watchClient>,
    headers: Headers.Input | undefined,
  ) => Stream.Stream<A, E>,
) => Stream.Stream<A, WorkspaceError>

const WorkspacePingTimeout = Context.Reference<Effect.Effect<void>>('web/WorkspacePingTimeout', {
  defaultValue: () => Effect.void,
})

export const workspaceSocketProtocol = RpcClient.layerProtocolSocket({
  pingTimeout: workspacePingTimeout,
  onPingTimeout: Effect.flatten(WorkspacePingTimeout),
}).pipe(Layer.provide(RpcSerialization.layerJson))

const watchRetry = Schedule.min([
  Schedule.exponential('400 millis'),
  Schedule.spaced('5 seconds'),
]).pipe(
  Schedule.while(({ input }: { readonly input: WorkspaceError }) => input.reason === 'Unavailable'),
)

const reconnectGeneration = Schema.optionalKey(Schema.Natural)

export const WatchedThread = Schema.Struct({ ...ThreadDetail.fields, reconnectGeneration })

export const WatchedWorkspace = Schema.Struct({
  ...Workspace.fields,
  reconnectGeneration,
  reconnecting: Schema.optionalKey(Schema.Literal(true)),
})

const watchedSnapshot = <A extends Workspace | ThreadDetail>(snapshot: A, generation?: number) =>
  generation ? { ...snapshot, reconnectGeneration: generation } : snapshot

const observeWorkspace = (open: OpenWatch) => {
  const traffic = { fullSnapshots: 0, deltas: 0, receivedRows: 0 }
  let held: WorkspaceState | undefined

  const forgetCursor = () => {
    held = held === undefined ? undefined : { ...held, cursor: undefined }
  }

  let resuming = false
  let connectedAt: bigint | undefined
  let disconnectedAt: bigint | undefined
  let timedOut = false
  let outage: { readonly start: bigint; readonly cause: string } | undefined

  const disconnected = (cause: string) =>
    Effect.gen(function* () {
      if (outage !== undefined) {
        return
      }

      const start = disconnectedAt ?? (yield* Clock.monotonicTimeNanos)

      const connectedMs =
        connectedAt === undefined ? undefined : Duration.toMillis(start - connectedAt)

      outage = { start, cause }

      yield* Effect.logInfo({ event: 'workspace.disconnected', cause, connectedMs }).pipe(
        Effect.annotateLogs({ ...traffic }),
      )

      traffic.fullSnapshots = 0

      traffic.receivedRows = 0

      traffic.deltas = 0
    })

  const recovered = Effect.fnUntraced(function* (snapshot: WireWorkspace) {
    if (outage === undefined) {
      return
    }

    const durationMs = Duration.toMillis((yield* Clock.monotonicTimeNanos) - outage.start)

    yield* Effect.logInfo({ event: 'workspace.recovered', cause: outage.cause, durationMs }).pipe(
      Effect.annotateLogs({ recoveryRows: snapshot.threads.length }),
    )

    outage = undefined
  })

  return open((client, headers) => {
    const base = Headers.set(Headers.fromInput(headers), workspaceSyncHeader, '1')
    const cursor = held?.cursor

    resuming = cursor?.checkpoint !== undefined && globalThis.crypto?.subtle !== undefined

    const resume = resuming ? JSON.stringify(cursor) : outage ? 'reset' : undefined

    return client
      .WatchWorkspace(undefined, {
        streamBufferSize: 0,
        headers: resume ? Headers.set(base, workspaceResumeHeader, resume) : base,
      })
      .pipe(
        Stream.tapError((error) => {
          if (error._tag === 'WorkspaceError') {
            return error.reason === 'Unavailable' ? disconnected(error.reason) : Effect.void
          }

          if (error.reason._tag === 'RpcClientDefect') {
            forgetCursor()
          }

          return disconnected(timedOut ? 'PingTimeout' : error.reason._tag)
        }),
      )
  }).pipe(
    Stream.provideService(
      WorkspacePingTimeout,
      Effect.sync(() => {
        timedOut = true
      }),
    ),
    Stream.provideService(RpcClient.ConnectionHooks, {
      onConnect: Effect.map(Clock.monotonicTimeNanos, (now) => {
        connectedAt = now

        disconnectedAt = undefined

        timedOut = false
      }),
      onDisconnect: Effect.map(Clock.monotonicTimeNanos, (now) => {
        disconnectedAt = now
      }),
    }),
    Stream.mapEffect((frame) =>
      Effect.gen(function* () {
        traffic.receivedRows += frame.threads.length

        const state = yield* confirmWorkspaceFrame(held, frame, resuming)

        resuming = false

        if (!state) {
          forgetCursor()

          yield* disconnected('InvalidFrame')

          return yield* new WorkspaceError({ reason: 'Unavailable' })
        }

        held = state

        if (frame.sync?._tag === 'Delta') {
          traffic.deltas++
        } else if (frame.sync?._tag !== 'Synchronized') {
          traffic.fullSnapshots++
        }

        yield* recovered(frame)

        return state.workspace
      }),
    ),
    Stream.onEnd(disconnected('StreamEnded')),
  )
}

const workspaceSnapshots = (open: OpenWatch) =>
  Stream.suspend(() => {
    let latest: typeof WatchedWorkspace.Type | undefined

    return observeWorkspace(open).pipe(
      Stream.map((next) => {
        latest = next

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

export const applyThreadFrame = (
  thread: typeof WatchedThread.Type | undefined,
  frame: ThreadFrame,
  generation?: number,
): typeof WatchedThread.Type | undefined => {
  if (frame._tag === 'Detail') {
    return watchedSnapshot(threadSnapshot(thread, frame.thread), generation)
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
  (id: ThreadId) => Stream.Stream<typeof WatchedThread.Type, WorkspaceError>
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

const threadSnapshots = (
  open: OpenWatch,
  id: ThreadId,
  detailGeneration: (previous: number | undefined, firstDetail: boolean) => number,
) =>
  Stream.suspend(() => {
    let generation: number | undefined
    let latest: typeof WatchedThread.Type | undefined

    return open((client, headers) =>
      client.WatchThread(
        { id },
        {
          streamBufferSize: 0,
          headers: Headers.set(Headers.fromInput(headers), threadMetadataHeader, '1'),
        },
      ),
    ).pipe(
      Stream.map((frame) => {
        if (frame._tag === 'Detail') {
          if (frame.thread.id !== id || frame.thread.sequence < (latest?.sequence ?? 0)) {
            return undefined
          }

          generation = detailGeneration(generation, latest === undefined)
        }

        latest = applyThreadFrame(latest, frame, generation)

        return latest
      }),
      Stream.filter((thread) => thread !== undefined),
      Stream.catch((error) => {
        const previous = latest

        latest = undefined

        if (error.reason !== 'Unavailable' || previous?.reconnectGeneration === undefined) {
          return Stream.fail(error)
        }

        const { reconnectGeneration: _, ...retained } = previous

        return Stream.succeed(retained).pipe(Stream.concat(Stream.fail(error)))
      }),
      Stream.retry(watchRetry),
    )
  })

const conversationWatches = (open: OpenWatch) =>
  Layer.suspend(() => {
    let workspaceGeneration = 0
    let pendingGeneration: number | undefined
    let nextGeneration = 1

    const reserveGeneration = () => {
      pendingGeneration ??= nextGeneration++

      return pendingGeneration
    }

    const workspace = workspaceSnapshots(open).pipe(
      Stream.map((snapshot) => {
        if (snapshot.reconnecting) {
          workspaceGeneration = reserveGeneration()
        } else {
          pendingGeneration = undefined
        }

        return watchedSnapshot(snapshot, workspaceGeneration)
      }),
    )

    const detailGeneration = (previous: number | undefined, firstDetail: boolean) => {
      if (previous === undefined || previous < workspaceGeneration) {
        return workspaceGeneration
      }

      if (firstDetail) {
        return reserveGeneration()
      }

      return previous === pendingGeneration ? previous : workspaceGeneration
    }

    return Layer.merge(
      Layer.succeed(WorkspaceWatch, workspace),
      Layer.succeed(ThreadWatch, (id) => threadSnapshots(open, id, detailGeneration)),
    )
  })

export const workspaceWatches = (
  socketProtocol: Layer.Layer<RpcClient.Protocol>,
  access: {
    readonly token: () => Redacted.Redacted<string> | undefined
    readonly lock: () => void
  },
) => {
  const open: OpenWatch = (request) =>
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
    conversationWatches(open),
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
  )
}
