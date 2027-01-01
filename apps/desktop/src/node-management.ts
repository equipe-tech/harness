import type { EnvironmentId } from '@harness/contracts/ids'
import { isNodeSessionToken } from '@harness/contracts/workspace-environment'
import { Clock, Effect, FileSystem, Redacted } from 'effect'

import { discoverNode } from './node-discovery.ts'
import { nodeRegistry, NodeRegistryError } from './node-registry.ts'
import { redeemPairing, SshError, sshRoute } from './ssh-pairing.ts'
import type { SshRoute } from './ssh-pairing.ts'
import { openTunnel } from './ssh-tunnel.ts'
import { withSshDestination } from './ssh-workspace.ts'
import type { SshWorkspace, TunnelLifetime } from './ssh-workspace.ts'

type Route = typeof SshRoute.Type

const mismatch = () => new SshError({ reason: 'EnvironmentMismatch' })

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

    const server =
      action === 'renew'
        ? yield* pair(ssh, id)
        : { ...(yield* discoverNode(ssh)), session: previous.server.session }

    if (server.environment.id !== id) {
      return yield* mismatch()
    }

    yield* withSshDestination({ ssh, server }, Effect.void)

    yield* registry.replace(previous, { ssh, server })

    return server.environment
  })

  const connect =
    (scope: 'Workspace' | 'Projects') =>
    <A, E, R>(
      id: EnvironmentId,
      use: Effect.Effect<A, E, R | SshWorkspace>,
      lifetime?: (revision: string) => TunnelLifetime,
    ) =>
      Effect.gen(function* () {
        const destination = yield* registry.get(id)
        const session = Redacted.value(destination.server.session)
        const remaining = Number(session.split('.', 1)[0]) - (yield* Clock.currentTimeMillis)

        if (scope === 'Projects' && (!isNodeSessionToken(session) || remaining <= 0)) {
          return yield* new SshError({ reason: 'Pairing' })
        }

        const run = withSshDestination(destination, use, lifetime?.(destination.revision))

        return yield* lifetime
          ? run.pipe(
              Effect.timeoutOrElse({
                duration: remaining,
                orElse: () => Effect.fail(new SshError({ reason: 'Pairing' })),
              }),
            )
          : run
      })

  return {
    add,
    update,
    registrations: registry.registrations,
    list: Effect.map(registry.list, (nodes) => ({ default: 'local', nodes })),
    remove: registry.remove,
    connect: connect('Workspace'),
    projects: connect('Projects'),
  }
}
