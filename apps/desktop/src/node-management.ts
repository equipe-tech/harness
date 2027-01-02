import type { EnvironmentId } from '@harness/contracts/ids'
import { isNodeSessionToken } from '@harness/contracts/workspace-environment'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, FileSystem, Redacted } from 'effect'
import type { Scope } from 'effect'

import { canRetry, superviseConnection } from './connection-supervisor.ts'
import type { Supervision } from './connection-supervisor.ts'
import { nodeLinger } from './node-availability.ts'
import { discoverNode } from './node-discovery.ts'
import { nodeRegistry, NodeRegistryError } from './node-registry.ts'
import { redeemPairing, SshError, sshRoute } from './ssh-pairing.ts'
import type { SshRoute } from './ssh-pairing.ts'
import { openTunnel } from './ssh-tunnel.ts'
import { holdSshDestination, withSshDestination } from './ssh-workspace.ts'
import type { SshWorkspace } from './ssh-workspace.ts'

type Route = typeof SshRoute.Type

type Saved = Effect.Success<ReturnType<ReturnType<typeof nodeRegistry>['get']>>

type NodeFailure = SshError | NodeRegistryError | WorkspaceError

type NodeLifetime = Supervision<NodeFailure> & {
  readonly claim: (...revisions: ReadonlyArray<string>) => void
  readonly online: Effect.Effect<never, WorkspaceError, SshWorkspace | Scope.Scope>
}

const mismatch = () => new SshError({ reason: 'EnvironmentMismatch' })

const locate = Effect.fnUntraced(function* (
  { server: { environment, session } }: Saved,
  ssh: Route,
) {
  const endpoint = yield* discoverNode(ssh)

  if (endpoint.environment.id !== environment.id) {
    return yield* mismatch()
  }

  return { ...endpoint, session }
})

const projectAccess = Effect.fnUntraced(function* ({ server }: Saved) {
  const session = Redacted.value(server.session)
  const remaining = Number(session.split('.', 1)[0]) - (yield* Clock.currentTimeMillis)

  if (!isNodeSessionToken(session) || remaining <= 0) {
    return yield* new SshError({ reason: 'Pairing' })
  }

  return remaining
})

const pair = Effect.fnUntraced(
  function* (ssh: Route, id: EnvironmentId) {
    const fs = yield* FileSystem.FileSystem
    const { socket, port, code } = yield* discoverNode(ssh, id)

    if (!code) {
      return yield* new SshError({ reason: 'Pairing' })
    }

    const directory = yield* fs.makeTempDirectoryScoped({
      directory: '/tmp',
      prefix: 'harness-pair-',
    })

    const tunnel = yield* openTunnel({ ssh, server: { socket } }, directory)
    const url = new URL(`http://127.0.0.1:${port}`)

    const result = yield* redeemPairing(tunnel.socket, url, code).pipe(
      Effect.raceFirst(tunnel.exited),
    )

    if (result.environment.id !== id) {
      return yield* mismatch()
    }

    return { ...result, socket }
  },
  Effect.scoped,
  Effect.catchTag('PlatformError', () => Effect.fail(new SshError({ reason: 'Configuration' }))),
)

export const manageNodes = (directory: string) => {
  const registry = nodeRegistry(directory)

  const add = Effect.fnUntraced(function* (id: EnvironmentId, config: string) {
    const existing = yield* registry.get(id).pipe(
      Effect.catchIf(
        ({ reason }) => reason === 'NotFound',
        () => Effect.succeed(undefined),
      ),
    )

    if (existing) {
      return yield* new NodeRegistryError({ reason: 'Duplicate' })
    }

    const ssh = yield* sshRoute(config)
    const server = yield* pair(ssh, id)

    yield* withSshDestination({ ssh, server }, Effect.void)

    yield* registry.add({ ssh, server })

    return server.environment
  })

  const update = Effect.fnUntraced(function* (
    id: EnvironmentId,
    action: 'refresh' | 'renew',
    config?: string,
  ) {
    const previous = yield* registry.get(id)
    const ssh = config === undefined ? previous.ssh : yield* sshRoute(config)

    const server = action === 'renew' ? yield* pair(ssh, id) : yield* locate(previous, ssh)

    yield* withSshDestination({ ssh, server }, Effect.void)

    yield* registry.replace(previous, { ssh, server })

    return server.environment
  })

  const connect = <A, E, R>(id: EnvironmentId, use: Effect.Effect<A, E, R | SshWorkspace>) =>
    Effect.flatMap(registry.get(id), (destination) => withSshDestination(destination, use))

  const linger = (id: EnvironmentId) =>
    Effect.flatMap(registry.get(id), ({ ssh }) => nodeLinger(ssh))

  const projects = <A, E, R>(id: EnvironmentId, use: Effect.Effect<A, E, R | SshWorkspace>) =>
    Effect.gen(function* () {
      const destination = yield* registry.get(id)

      yield* projectAccess(destination)

      return yield* withSshDestination(destination, use)
    })

  const hold = (id: EnvironmentId, { claim, online, ...supervision }: NodeLifetime) =>
    superviseConnection<NodeFailure, Effect.Services<ReturnType<typeof discoverNode>>>(
      (established) =>
        Effect.gen(function* () {
          const saved = yield* registry.get(id)
          const remaining = yield* projectAccess(saved)
          let proved = false

          claim(saved.revision)

          const open = (
            destination: Omit<Saved, 'revision'>,
            commit: Effect.Effect<unknown, NodeRegistryError, FileSystem.FileSystem>,
          ) =>
            holdSshDestination(destination, (verify) =>
              Effect.suspend(() => {
                proved = true

                return commit
              }).pipe(Effect.andThen(Effect.raceFirst(online, established(verify)))),
            )

          const relocate = Effect.fnUntraced(function* (stale: WorkspaceError) {
            const server = yield* locate(saved, saved.ssh).pipe(
              Effect.mapError((error) =>
                canRetry(error) || error.reason === 'NotInstalled' ? stale : error,
              ),
            )

            if (server.socket === saved.server.socket && server.port === saved.server.port) {
              return yield* stale
            }

            const destination = { ssh: saved.ssh, server }
            const revision = crypto.randomUUID()

            claim(saved.revision, revision)

            return yield* open(destination, registry.replace(saved, destination, revision))
          })

          const current = registry.get(id).pipe(
            Effect.filterOrFail(
              ({ revision }) => revision === saved.revision,
              () => new NodeRegistryError({ reason: 'Conflict' }),
            ),
          )

          return yield* open(saved, current).pipe(
            Effect.catchTag('WorkspaceError', (error) =>
              proved || error.reason !== 'Unavailable' ? Effect.fail(error) : relocate(error),
            ),
            Effect.timeoutOrElse({
              duration: remaining,
              orElse: () => Effect.fail(new SshError({ reason: 'Pairing' })),
            }),
          )
        }),
      supervision,
    )

  return {
    add,
    update,
    registrations: registry.registrations,
    list: Effect.map(registry.list, (nodes) => ({ default: 'local', nodes })),
    remove: registry.remove,
    connect,
    linger,
    projects,
    hold,
  }
}
