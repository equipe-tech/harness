import type { CloneProgress, CloneRepository } from '@harness/contracts/github-repositories'
import type { ThreadId } from '@harness/contracts/ids'
import type { CreateProject, ProjectCreation } from '@harness/contracts/project-creation'
import type { AccountSignIn, ProviderName } from '@harness/contracts/provider-account'
import { sideChatsHeader } from '@harness/contracts/side-chat'
import {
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
import { workspaceResumeHeader } from '@harness/contracts/workspace-sync'
import type { WorkspaceState } from '@harness/contracts/workspace-sync'
import { Clock, Context, Duration, Effect, Layer, Redacted, Schedule, Schema, Stream } from 'effect'
import { Headers } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'

import { latestFirst } from '../thread-summary.ts'
import { BackgroundWatch } from './BackgroundWatch.ts'
import { GitHubStreams } from './GitHubStreams.ts'
import { pullRequestWatch } from './PullRequestWatch.ts'
import { roomWatch } from './RoomWatch.ts'
import { TerminalWatch } from './TerminalWatch.ts'
import {
  ThreadAttemptFailed,
  followThreadFrame,
  joinThreadParts,
  reconnectGeneration,
  watchedSnapshot,
} from './thread-frames.ts'
import type { WatchedThread } from './thread-frames.ts'
import { threadWatchHeaders } from './thread-headers.ts'
import { workspaceFailure } from './workspace-failure.ts'
import { disconnectCause, workspaceRecovered, WorkspaceVerifier } from './workspace-recovery.ts'
import type { WorkspaceOutage } from './workspace-recovery.ts'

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

export type OpenWatch = <A, E extends { readonly _tag: string }>(
  request: (
    client: Effect.Success<typeof watchClient>,
    headers: Headers.Input | undefined,
  ) => Stream.Stream<A, E, RpcClient.Protocol>,
) => Stream.Stream<A, WorkspaceError>

export class WorkspaceLive extends Context.Service<WorkspaceLive, OpenWatch>()(
  'web/WorkspaceLive',
) {}

const WorkspacePingTimeout = Context.Reference<Effect.Effect<void>>('web/WorkspacePingTimeout', {
  defaultValue: () => Effect.void,
})

export const workspaceSocketProtocol = RpcClient.layerProtocolSocket({
  pingTimeout: workspacePingTimeout,
  retryPolicy: Schedule.recurs(0),
  onPingTimeout: Effect.flatten(WorkspacePingTimeout),
}).pipe(Layer.provide(RpcSerialization.layerJson))

const watchRetry = Schedule.min([
  Schedule.exponential('400 millis'),
  Schedule.spaced('5 seconds'),
]).pipe(
  Schedule.while(({ input }: { readonly input: WorkspaceError }) => input.reason === 'Unavailable'),
)

export const WatchedWorkspace = Schema.Struct({
  ...Workspace.fields,
  reconnectGeneration,
  reconnecting: Schema.optionalKey(Schema.Literal(true)),
})

const observeWorkspace = (open: OpenWatch) => {
  const traffic = { fullSnapshots: 0, deltas: 0, receivedRows: 0 }
  let held: WorkspaceState | undefined

  const forgetCursor = () => {
    held = held === undefined ? undefined : { ...held, cursor: undefined }
  }

  let connectedAt: bigint | undefined
  let disconnectedAt: bigint | undefined
  let timedOut = false
  let outage: WorkspaceOutage | undefined

  const disconnected = (cause: WorkspaceOutage['cause']) =>
    Effect.gen(function* () {
      if (outage !== undefined) {
        return
      }

      const start = disconnectedAt ?? (yield* Clock.monotonicTimeNanos)

      const connectedMs =
        connectedAt === undefined ? undefined : Duration.toMillis(start - connectedAt)

      outage = { start, cause, connectedMs, hadLiveWorkspace: held?.workspace.preview === false }

      yield* Effect.logInfo({ event: 'workspace.disconnected', cause, connectedMs }).pipe(
        Effect.annotateLogs({ ...traffic }),
      )

      traffic.fullSnapshots = 0

      traffic.receivedRows = 0

      traffic.deltas = 0
    })

  return open((client, headers) => {
    const base = Headers.setAll(Headers.fromInput(headers), {
      [workspaceSyncHeader]: '1',
      [sideChatsHeader]: '1',
    })

    let attemptBase = held
    const cursor = attemptBase?.cursor
    let resuming = cursor?.checkpoint !== undefined && globalThis.crypto?.subtle !== undefined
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

          return disconnected(timedOut ? 'PingTimeout' : disconnectCause(error.reason._tag))
        }),
        Stream.mapEffect((frame) =>
          Effect.gen(function* () {
            const verify = yield* WorkspaceVerifier
            const state = yield* verify(attemptBase, frame, resuming)

            attemptBase = state

            resuming = false

            return { frame, state }
          }),
        ),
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
    Stream.mapEffect(({ frame, state }) =>
      Effect.gen(function* () {
        traffic.receivedRows += frame.threads.length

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

        if (outage !== undefined) {
          yield* workspaceRecovered(outage, frame)

          outage = undefined
        }

        return state.workspace
      }),
    ),
    Stream.onEnd(disconnected('StreamEnded')),
  )
}

const workspaceSnapshots = (open: OpenWatch) =>
  Stream.suspend(() => {
    let latest: typeof WatchedWorkspace.Type | undefined
    let received: Workspace['threads'] | undefined
    let listed: Workspace['threads'] = []

    return observeWorkspace(open).pipe(
      Stream.map((next) => {
        if (next.threads !== received) {
          received = next.threads

          listed = latestFirst(received)
        }

        latest = { ...next, threads: listed }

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

export { workspaceFailure } from './workspace-failure.ts'

export const workspaceCall = <Request, A, E extends { readonly _tag: string }, R>(
  call: (client: WorkspaceClient['Service']) => (request: Request) => Effect.Effect<A, E, R>,
) =>
  Effect.map(
    WorkspaceClient,
    (client) => (request: Request) => call(client)(request).pipe(Effect.mapError(workspaceFailure)),
  )

const unknownRequest = (defect: unknown) =>
  typeof defect === 'string' && defect.startsWith('Unknown request tag: ')

export const requireServerSupport = <A, E extends { readonly _tag: string }, R, F = never>(
  request: Effect.Effect<A, E, R>,
  outdated: (defect: unknown) => boolean = () => false,
  preserve?: (error: E) => F | undefined,
) =>
  request.pipe(
    Effect.mapError((error) => preserve?.(error) ?? workspaceFailure(error)),
    Effect.catchDefect((defect) => {
      const reason = unknownRequest(defect) || outdated(defect) ? 'ServerOutdated' : 'Unavailable'

      return Effect.fail(new WorkspaceError({ reason }))
    }),
  )

export class ThreadWatch extends Context.Service<
  ThreadWatch,
  (id: ThreadId) => Stream.Stream<typeof WatchedThread.Type, WorkspaceError>
>()('web/ThreadWatch') {}

export class WorkspaceWatch extends Context.Service<
  WorkspaceWatch,
  Stream.Stream<typeof WatchedWorkspace.Type, WorkspaceError>
>()('web/WorkspaceWatch') {}

export class AccountSignInStream extends Context.Service<
  AccountSignInStream,
  (provider: ProviderName) => Stream.Stream<AccountSignIn, WorkspaceError>
>()('web/AccountSignInStream') {}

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
      joinThreadParts(
        client.WatchThread(
          { id },
          {
            streamBufferSize: 0,
            headers: Headers.setAll(Headers.fromInput(headers), threadWatchHeaders),
          },
        ),
      ),
    ).pipe(
      Stream.mapEffect((frame) => {
        const next = followThreadFrame(id, { latest, generation }, frame, detailGeneration)

        if (next === 'Gap') {
          return Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))
        }

        if (next === 'Stale') {
          return Effect.undefined
        }

        latest = next.latest

        generation = next.generation

        return Effect.succeed(latest)
      }),
      Stream.filter((thread) => thread !== undefined),
      Stream.tapError(({ reason }) =>
        reason === 'Unavailable' ? Effect.flatten(ThreadAttemptFailed) : Effect.void,
      ),
      Stream.catch((error) => {
        const previous = latest

        latest = undefined

        if (error.reason !== 'Unavailable' || previous === undefined) {
          return Stream.fail(error)
        }

        const { reconnectGeneration: _, ...retained } = previous

        return Stream.succeed({ ...retained, retrying: true as const }).pipe(
          Stream.concat(Stream.fail(error)),
        )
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
    readonly verify?: (
      exchange: (challenge: string) => Effect.Effect<string, WorkspaceError>,
    ) => Effect.Effect<void, { readonly _tag: string }>
    readonly redirect?: () => void
    readonly guard?: <A, E>(stream: Stream.Stream<A, E>) => Stream.Stream<A, E | WorkspaceError>
  },
) => {
  const open: OpenWatch = (request) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const client = yield* watchClient

        if (access.verify) {
          yield* access.verify((challenge) =>
            requireServerSupport(client.ProveEnvironment({ challenge })),
          )
        }

        const token = access.token()

        const headers =
          token === undefined ? undefined : { authorization: `Bearer ${Redacted.value(token)}` }

        return request(client, headers)
      }),
    ).pipe(
      Stream.provide(socketProtocol),
      (stream) => (access.guard ? access.guard(stream) : stream),
      Stream.mapError(workspaceFailure),
      Stream.tapError(({ reason }) => {
        if (reason === 'EnvironmentMismatch' && access.redirect) {
          return Effect.sync(access.redirect)
        }

        return reason === 'Unauthorized' ? Effect.sync(access.lock) : Effect.void
      }),
    )

  return Layer.mergeAll(
    Layer.succeed(WorkspaceLive, open),
    Layer.succeed(BackgroundWatch, {
      commands: (id) =>
        open((client, headers) => client.WatchBackgroundCommands({ id }, { headers })).pipe(
          Stream.retry(watchRetry),
        ),
      log: (id, commandId) =>
        open((client, headers) => client.WatchBackgroundLog({ id, commandId }, { headers })),
    }),
    conversationWatches(open),
    pullRequestWatch(open, watchRetry, unknownRequest),
    roomWatch(open, watchRetry, unknownRequest),
    Layer.succeed(TerminalWatch, {
      list: (id) =>
        open((client, headers) => client.WatchTerminals({ id }, { headers })).pipe(
          Stream.retry(watchRetry),
        ),
      screen: (target, interrupted) =>
        open((client, headers) => client.WatchTerminal(target, { headers })).pipe(
          Stream.tapError(() => interrupted),
          Stream.retry(watchRetry),
        ),
    }),
    Layer.succeed(AccountSignInStream, (provider) =>
      open((client, headers) => client.AddAccount({ provider }, { headers })),
    ),
    Layer.succeed(GitHubStreams, {
      connect: open((client, headers) => client.ConnectGitHub(undefined, { headers })),
      grant: (login) => open((client, headers) => client.GrantGitHubAccess({ login }, { headers })),
      update: open((client, headers) => client.UpdateGitHubCli(undefined, { headers })),
    }),
    Layer.succeed(CloneRepositoryStream, (request) =>
      open((client, headers) => client.CloneRepository(request, { headers })),
    ),
    Layer.succeed(CreateProjectStream, (request) =>
      open((client, headers) => client.CreateProject(request, { headers })),
    ),
  )
}
