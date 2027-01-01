import { join } from 'node:path'

import { WorkspaceError, workspaceSocketPath } from '@harness/contracts/workspace-rpc'
import { Context, Deferred, Effect, FileSystem, Layer, Schedule } from 'effect'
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
import { WorkspaceClient } from '../../web/src/workspace/services/WorkspaceClient.ts'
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

export type TunnelLifetime = {
  readonly online: Effect.Effect<never, WorkspaceError, SshWorkspace | Scope.Scope>
  readonly reconnecting: Effect.Effect<void>
}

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

const supervise = (
  destination: Destination,
  directory: string,
  connect: Effect.Success<ReturnType<typeof workspace>>['connect'],
  ready: Deferred.Deferred<void>,
  lifetime?: TunnelLifetime,
) =>
  Effect.gen(function* () {
    const tunnel = yield* openTunnel(destination, directory)

    yield* connect(tunnel.socket)

    yield* Deferred.succeed(ready, undefined)

    return yield* lifetime
      ? Effect.raceFirst(tunnel.exited, Effect.scoped(lifetime.online))
      : tunnel.exited
  }).pipe(
    Effect.scoped,
    Effect.tapError(() =>
      lifetime && Deferred.isDoneUnsafe(ready) ? lifetime.reconnecting : Effect.void,
    ),
    Effect.retry({
      while: (error) =>
        Deferred.isDoneUnsafe(ready) &&
        (error.reason === 'Connection' ||
          error.reason === 'Timeout' ||
          error.reason === 'Unavailable'),
      schedule: Schedule.exponential('400 millis'),
      times: 4,
    }),
  )

export const withSshDestination = <A, E, R>(
  destination: Destination,
  use: Effect.Effect<A, E, R | SshWorkspace>,
  lifetime?: TunnelLifetime,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const directory = yield* fs
      .makeTempDirectoryScoped({ directory: '/tmp', prefix: 'harness-ssh-' })
      .pipe(Effect.mapError(() => new SshError({ reason: 'Configuration' })))

    const { services, connect, denied } = yield* workspace(destination, directory)
    const ready = yield* Deferred.make<void>()

    return yield* Deferred.await(ready).pipe(
      Effect.andThen(Effect.scoped(Effect.provideContext(use, services))),
      Effect.raceFirst(denied),
      Effect.raceFirst(
        supervise(destination, directory, connect, ready, lifetime).pipe(
          Effect.provideContext(services),
        ),
      ),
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
