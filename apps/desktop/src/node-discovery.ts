import type { EnvironmentId } from '@harness/contracts/ids'
import { ByteSize, Effect, Schema, Stream } from 'effect'
import type { ChildProcess } from 'effect/process'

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

const lookup = `set -eu
[ "$(uname -s)" = Linux ] || exit 21
unset HARNESS_DATABASE HARNESS_PORT
node="$HOME/.harness/node/harness"
if [ ! -x "$node" ]; then
  if command -v harness >/dev/null; then
    node=harness
  elif [ -e "$HOME/.harness/node" ] || [ -e "$HOME/.harness/threads.sqlite" ] || [ -e "$HOME/.harness/threads.sqlite.server.json" ]; then
    exit 24
  else
    exit 20
  fi
fi
"$node" --help | grep -Eq '^[[:space:]]+node-info[[:space:]]' || exit 21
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
    const command = pair ? `${lookup} --pair ${pair}` : lookup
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
