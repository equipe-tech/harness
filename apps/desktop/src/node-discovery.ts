import type { EnvironmentId } from '@harness/contracts/ids'
import { nodeProjectsCapability } from '@harness/contracts/workspace-environment'
import { ByteSize, Effect, Schema, Stream } from 'effect'
import type { ChildProcess } from 'effect/process'

import { nodePaths } from './node-shell.ts'
import { SshEndpoint, SshError } from './ssh-pairing.ts'
import type { SshRoute } from './ssh-pairing.ts'
import { spawnSsh } from './ssh-tunnel.ts'

const response = Schema.fromJsonString(
  Schema.Struct({
    ...SshEndpoint.fields,
    code: Schema.optionalKey(
      Schema.RedactedFromValue(Schema.String.check(Schema.isPattern(/^[\w-]{43}$/u))),
    ),
  }),
)

const incompatible = () => new SshError({ reason: 'ServerOutdated' })

export const nodeCommand = Effect.fnUntraced(
  function* (ssh: typeof SshRoute.Type, command: string, input?: ChildProcess.CommandInput) {
    const { child, reason } = yield* spawnSsh(ssh, { command, ...(input && { input }) })

    const output = yield* child.stdout.pipe(
      Stream.mapError(() => new SshError({ reason: 'Connection' })),
      Stream.limitBytes(ByteSize.bytes(4096), () => Stream.fail(incompatible())),
      Stream.decodeText(),
      Stream.mkString,
    )

    const exit = yield* child.exitCode

    if (exit === 255) {
      return yield* new SshError({ reason: yield* reason })
    }

    return { output, exit: Number(exit) }
  },
  Effect.scoped,
  Effect.catchTag('PlatformError', () => Effect.fail(new SshError({ reason: 'Connection' }))),
)

const lookup = `${nodePaths}
node="$root/node/harness"
if [ -e "$root/node" ]; then
  [ -d "$root/node" ] && safe "$root/node" || exit 23
elif [ -L "$root/node" ]; then
  exit 24
fi
if [ -e "$node" ]; then
  [ -f "$node" ] && [ -x "$node" ] && safe "$node" || exit 23
elif [ -L "$node" ]; then
  exit 24
elif (PATH="$account_path"; command -v harness >/dev/null); then
  node=harness
else
  fresh
  exit 20
fi
PATH="$account_path"
"$node" --help | /usr/bin/grep -Eq '^[[:space:]]+node-info[[:space:]]' || exit 21
exec "$node" node-info`

const errors = new Map<number, SshError['reason']>([
  [20, 'NotInstalled'],
  [21, 'ServerOutdated'],
  [22, 'EnvironmentMismatch'],
  [23, 'Untrusted'],
  [24, 'Unavailable'],
])

export const discoverNode = Effect.fnUntraced(
  function* (ssh: typeof SshRoute.Type, pair?: EnvironmentId) {
    const command = pair ? `${lookup} --pair ${pair} --${nodeProjectsCapability}` : lookup
    const { output, exit } = yield* nodeCommand(ssh, command)

    if (exit !== 0) {
      return yield* new SshError({ reason: errors.get(exit) ?? 'ServerOutdated' })
    }

    const endpoint = yield* Schema.decodeUnknownEffect(response)(output, {
      onExcessProperty: 'error',
    }).pipe(Effect.mapError(incompatible))

    if (pair && pair !== endpoint.environment.id) {
      return yield* new SshError({ reason: 'EnvironmentMismatch' })
    }

    if (Boolean(pair) !== Boolean(endpoint.code)) {
      return yield* incompatible()
    }

    return endpoint
  },
  Effect.timeout('24 seconds'),
  Effect.catchTag('TimeoutError', () => Effect.fail(new SshError({ reason: 'Timeout' }))),
)
