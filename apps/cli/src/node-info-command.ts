import { EnvironmentId } from '@harness/contracts/ids'
import { nodeProjectsCapability } from '@harness/contracts/workspace-environment'
import {
  localDatabase,
  publishedServer,
  requestNodePairingAt,
  requestPairingAt,
} from '@harness/server/local-connection'
import { Config, Effect, Option, Redacted } from 'effect'
import { Command, Flag } from 'effect/cli'

import { ServerClient } from './server-client.ts'

const privateChannel = Config.String('SSH_CONNECTION').pipe(
  Config.withDefault(''),
  Effect.map((connection) => Boolean(connection) && !process.stdout.isTTY),
)

const refuse = (code: number) =>
  Effect.sync(() => {
    process.exitCode = code
  })

const running = (pid: number, port: number) =>
  Effect.gen(function* () {
    const client = yield* ServerClient
    const status = yield* client.GetServerStatus()

    return status.pid === pid && status.port === port
  }).pipe(Effect.provide(ServerClient.layer))

const mismatchedTarget = (
  projects: boolean,
  expected: EnvironmentId | undefined,
  actual: EnvironmentId,
) => (projects || expected !== undefined) && expected !== actual

const issueCode = Effect.fnUntraced(function* (
  socket: string,
  expected: EnvironmentId,
  projects: boolean,
) {
  const request = projects ? requestNodePairingAt : requestPairingAt
  const grant = yield* request(socket, expected)
  const link = new URL(Redacted.value(grant.link))

  return new URLSearchParams(link.hash.slice(1)).get('token')
})

export const nodeInfoCommand = Command.make(
  'node-info',
  {
    pair: Flag.String('pair').pipe(Flag.withSchema(EnvironmentId), Flag.optional),
    projects: Flag.Boolean(nodeProjectsCapability).pipe(
      Flag.withDefault(false),
      Flag.withDescription('Request a project session with --pair.'),
    ),
  },
  ({ pair, projects }) =>
    Effect.gen(function* () {
      const { environment, url, socket, pid } = yield* publishedServer(yield* localDatabase)

      if (!environment) {
        return yield* refuse(21)
      }

      const expected = Option.getOrUndefined(pair)

      if (mismatchedTarget(projects, expected, environment.id)) {
        return yield* refuse(22)
      }

      if (expected && !(yield* privateChannel)) {
        return yield* refuse(23)
      }

      const port = Number(url.port || 80)

      if (!expected && !(yield* running(pid, port))) {
        return yield* refuse(24)
      }

      const code = expected ? yield* issueCode(socket, expected, projects) : undefined

      process.stdout.write(JSON.stringify({ environment, socket, port, code }))
    }).pipe(
      Effect.timeout('10 seconds'),
      Effect.catchTag('UnsupportedPairing', () => refuse(21)),
      Effect.catch((error) => refuse(error._tag === 'UntrustedServerFile' ? 23 : 24)),
    ),
).pipe(
  Command.withDescription('Inspect the published node or issue a one-use pairing code over SSH.'),
)
