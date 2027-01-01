import { dirname } from 'node:path'

import { environmentHeader, WorkspaceEnvironment } from '@harness/contracts/workspace-environment'
import { requestPairing } from '@harness/server/local-connection'
import { readPrivateFile, requirePrivateDirectory } from '@harness/server/private-file'
import { Data, Effect, FileSystem, Redacted, Schema } from 'effect'

export class SshError extends Data.TaggedError('SshError')<{
  readonly reason:
    | 'Configuration'
    | 'Pairing'
    | 'HostKey'
    | 'Authentication'
    | 'Connection'
    | 'Timeout'
}> {}

const port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))
const path = Schema.String.check(Schema.isPattern(/^\/[\w./-]+$/u))

const route = Schema.fromJsonString(
  Schema.Struct({
    host: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/u)),
    user: Schema.String.check(Schema.isPattern(/^[a-zA-Z_][\w.-]{0,63}$/u)),
    port,
    identityFile: path,
    knownHosts: path,
  }),
)

const pairing = Schema.fromJsonString(
  Schema.Struct({
    environment: WorkspaceEnvironment,
    port,
    socket: Schema.String.check(
      Schema.isPattern(/^\/[\w./~-]+$/u),
      Schema.isMaxLength(103),
      Schema.isEndingWith('/server.sock'),
    ),
    session: Schema.RedactedFromValue(
      Schema.String.check(Schema.isPattern(/^\d{13}\.v1\.[\w-]{43}$/u)),
    ),
  }),
)

const readText = (file: string) =>
  Effect.map(readPrivateFile(file), (bytes) => new TextDecoder().decode(bytes))

export const sshDestination = Effect.fnUntraced(
  function* (config: string, credentials: string) {
    const options = { onExcessProperty: 'error' } as const
    const ssh = yield* Schema.decodeUnknownEffect(route)(yield* readText(config), options)
    const server = yield* Schema.decodeUnknownEffect(pairing)(yield* readText(credentials), options)

    return { ssh, server }
  },
  Effect.mapError(() => new SshError({ reason: 'Configuration' })),
)

export const pairSshWorkspace = (output: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    yield* requirePrivateDirectory(dirname(output))

    const { socket, link } = yield* requestPairing
    const url = new URL(Redacted.value(link))
    const code = new URLSearchParams(url.hash.slice(1)).get('token')

    const response = yield* Effect.tryPromise((signal) =>
      fetch(new URL('/session', url), {
        method: 'POST',
        unix: socket,
        proxy: false,
        redirect: 'error',
        headers: { origin: url.origin },
        body: code,
        signal,
      }),
    )

    if (!response.ok) {
      return yield* new SshError({ reason: 'Pairing' })
    }

    const environment = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(WorkspaceEnvironment),
    )(response.headers.get(environmentHeader))

    const session = Redacted.make(yield* Effect.tryPromise(() => response.text()))

    const contents = yield* Schema.encodeEffect(pairing)({
      socket,
      environment,
      session,
      port: Number(url.port || 80),
    })

    yield* fs.writeFileString(output, contents, { mode: 0o600, flag: 'wx' })
  }).pipe(
    Effect.timeout('10 seconds'),
    Effect.mapError(() => new SshError({ reason: 'Pairing' })),
  )
