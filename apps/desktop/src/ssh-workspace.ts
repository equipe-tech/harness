import { join } from 'node:path'

import { WorkspaceError, workspaceSocketPath } from '@harness/contracts/workspace-rpc'
import { Context, Deferred, Effect, FileSystem, Layer } from 'effect'
import type { Scope } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { Socket } from 'effect/socket'

import {
  workspaceConnection,
  WorkspaceTransport,
} from '../../web/src/workspace/services/EnvironmentConnection.ts'
import type {
  CloneRepositoryStream,
  ThreadWatch,
  WorkspaceLive,
  WorkspaceWatch,
} from '../../web/src/workspace/services/WorkspaceClient.ts'
import {
  WorkspaceClient,
  workspaceFailure,
} from '../../web/src/workspace/services/WorkspaceClient.ts'
import { superviseConnection, wakeSignal } from './connection-supervisor.ts'
import { SshError, sshDestination } from './ssh-pairing.ts'
import { openTunnel } from './ssh-tunnel.ts'

type Destination = Effect.Success<ReturnType<typeof sshDestination>>

export type SshWorkspace =
  | WorkspaceClient
  | WorkspaceWatch
  | CloneRepositoryStream
  | ThreadWatch
  | WorkspaceLive
  | WorkspaceTransport
  | HttpClient.HttpClient

const privateClient = (url: URL, socket: () => string) => {
  const http = Layer.effect(
    HttpClient.HttpClient,
    HttpClient.HttpClient.useSync(
      HttpClient.transformResponse((send) =>
        Effect.suspend(() => {
          const options: BunFetchRequestInit = {
            unix: socket(),
            proxy: false,
            redirect: 'error',
            timeout: 30_000,
          }

          return Effect.provideService(send, FetchHttpClient.RequestInit, options)
        }),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

  const live = Layer.succeed(
    Socket.WebSocketConstructor,
    () =>
      new WebSocket(`ws+unix://${socket()}:${workspaceSocketPath}`, {
        headers: { host: url.host, origin: url.origin },
      }),
  )

  return Layer.merge(http, live)
}

const workspace = Effect.fnUntraced(function* ({ server }: Destination, directory: string) {
  const denied = yield* Deferred.make<never, WorkspaceError>()
  const url = new URL(`http://127.0.0.1:${server.port}`)
  const offline = join(directory, 'offline')
  let socket = offline

  const block = (reason: WorkspaceError['reason']) => () =>
    Deferred.doneUnsafe(denied, Effect.fail(new WorkspaceError({ reason })))

  const connection = workspaceConnection(
    { _tag: 'Paired', origin: url.origin, expected: server.environment.id, token: server.session },
    block('Unauthorized'),
    block('EnvironmentMismatch'),
  ).pipe(Layer.provide(privateClient(url, () => socket)))

  const services = yield* Layer.buildWithMemoMap(
    WorkspaceClient.layer.pipe(Layer.provideMerge(connection)),
    yield* Layer.makeMemoMap,
    yield* Effect.scope,
  )

  const transport = Context.get(services, WorkspaceTransport)

  const connect = (path: string) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        socket = path
      }),
      () =>
        Effect.suspend(() => {
          socket = offline

          return transport.disconnect
        }),
    ).pipe(Effect.andThen(transport.confirm))

  return { services, connect, denied: Deferred.await(denied) }
})

const openDestination = Effect.fnUntraced(function* (destination: Destination) {
  const fs = yield* FileSystem.FileSystem

  const directory = yield* fs
    .makeTempDirectoryScoped({ directory: '/tmp', prefix: 'harness-ssh-' })
    .pipe(Effect.mapError(() => new SshError({ reason: 'Configuration' })))

  const { services, connect, denied } = yield* workspace(destination, directory)

  const dial = <E, R>(online: Effect.Effect<never, E, R>) =>
    Effect.gen(function* () {
      const tunnel = yield* openTunnel(destination, directory)

      yield* connect(tunnel.socket)

      return yield* Effect.raceFirst(tunnel.exited, Effect.scoped(online))
    }).pipe(Effect.scoped)

  return { services, denied, dial }
})

const refusals = new Set<WorkspaceError['reason']>([
  'Unauthorized',
  'EnvironmentMismatch',
  'ServerOutdated',
])

const answers = Effect.flatMap(WorkspaceClient, (client) => client.GetWorkerLimit()).pipe(
  Effect.asVoid,
  Effect.catchTag('WorkspaceError', (error) =>
    refusals.has(error.reason) ? Effect.fail(error) : Effect.void,
  ),
  Effect.mapError(workspaceFailure),
  Effect.timeoutOrElse({
    duration: '15 seconds',
    orElse: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
  }),
)

export const holdSshDestination = <E, R>(
  destination: Destination,
  online: (
    verify: Effect.Effect<void, WorkspaceError>,
  ) => Effect.Effect<never, E, R | SshWorkspace | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const { services, denied, dial } = yield* openDestination(destination)
    const verify = Effect.provideContext(answers, services)

    return yield* dial(online(verify)).pipe(
      Effect.provideContext(services),
      Effect.raceFirst(denied),
    )
  }).pipe(Effect.scoped)

export const withSshDestination = <A, E, R>(
  destination: Destination,
  use: Effect.Effect<A, E, R | SshWorkspace>,
) =>
  Effect.gen(function* () {
    const { services, denied, dial } = yield* openDestination(destination)
    const ready = yield* Deferred.make<void>()
    const { wakes } = yield* wakeSignal

    const supervised = superviseConnection(
      (established) =>
        dial(Effect.andThen(Deferred.succeed(ready, undefined), established(Effect.void))),
      {
        wakes,
        retrying: (error) => (Deferred.isDoneUnsafe(ready) ? Effect.void : Effect.fail(error)),
        exhausted: Effect.fail,
        resuming: Effect.void,
      },
    )

    return yield* Deferred.await(ready).pipe(
      Effect.andThen(Effect.scoped(Effect.provideContext(use, services))),
      Effect.raceFirst(denied),
      Effect.raceFirst(supervised),
    )
  }).pipe(Effect.scoped)

export const withSshWorkspace = <A, E, R>(
  config: string,
  credentials: string,
  use: Effect.Effect<A, E, R | SshWorkspace>,
) =>
  Effect.flatMap(sshDestination(config, credentials), (destination) =>
    withSshDestination(destination, use),
  )
