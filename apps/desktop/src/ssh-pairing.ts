import { dirname } from 'node:path'

import {
  environmentHeader,
  NodeSessionToken,
  WorkspaceEnvironment,
} from '@harness/contracts/workspace-environment'
import {
  localDatabase,
  publishedServer,
  requestNodePairingAt,
} from '@harness/server/local-connection'
import { readPrivateFile, requirePrivateDirectory } from '@harness/server/private-file'
import { ByteSize, Data, Effect, FileSystem, Redacted, Schema, Stream } from 'effect'

export class SshError extends Data.TaggedError('SshError')<{
  readonly reason:
    | 'Configuration'
    | 'Pairing'
    | 'HostKey'
    | 'Authentication'
    | 'Connection'
    | 'Timeout'
    | 'NotInstalled'
    | 'ServerOutdated'
    | 'EnvironmentMismatch'
    | 'Untrusted'
    | 'Unavailable'
    | 'Artifact'
    | 'InstallFailed'
    | 'InstallUnconfirmed'
}> {}

const port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))
const path = Schema.String.check(Schema.isPattern(/^\/[\w./-]+$/u))

export const SshRoute = Schema.Struct({
  host: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/u)),
  user: Schema.String.check(Schema.isPattern(/^[a-zA-Z_][\w.-]{0,63}$/u)),
  port,
  identityFile: path,
  knownHosts: path,
})

export const SshEndpoint = Schema.Struct({
  environment: WorkspaceEnvironment,
  port,
  socket: Schema.String.check(
    Schema.isPattern(/^\/[\w./~-]+$/u),
    Schema.isMaxLength(103),
    Schema.isEndingWith('/server.sock'),
  ),
})

export const SshPairing = Schema.Struct({
  ...SshEndpoint.fields,
  session: Schema.RedactedFromValue(
    Schema.Union([
      NodeSessionToken,
      Schema.String.check(Schema.isPattern(/^\d{13}\.v1\.[\w-]{43}$/u)),
    ]),
  ),
})

const pairing = Schema.fromJsonString(SshPairing)
const decodeSession = Schema.decodeUnknownEffect(Schema.RedactedFromValue(NodeSessionToken))

const readText = (file: string) =>
  Effect.map(readPrivateFile(file), (bytes) => new TextDecoder().decode(bytes))

const options = { onExcessProperty: 'error' } as const

export const sshRoute = (config: string) =>
  readText(config).pipe(
    Effect.flatMap((text) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(SshRoute))(text, options),
    ),
    Effect.mapError(() => new SshError({ reason: 'Configuration' })),
  )

export const sshDestination = Effect.fnUntraced(
  function* (config: string, credentials: string) {
    const ssh = yield* sshRoute(config)
    const server = yield* Schema.decodeUnknownEffect(pairing)(yield* readText(credentials), options)

    return { ssh, server }
  },
  Effect.mapError(() => new SshError({ reason: 'Configuration' })),
)

export const redeemPairing = Effect.fnUntraced(
  function* (socket: string, url: URL, code: Redacted.Redacted<string>) {
    const response = yield* Effect.tryPromise((signal) =>
      fetch(new URL('/session', url), {
        method: 'POST',
        unix: socket,
        proxy: false,
        redirect: 'error',
        headers: { origin: url.origin },
        body: Redacted.value(code),
        signal,
      }),
    )

    const body = response.body

    if (!response.ok || !body) {
      return yield* new SshError({ reason: 'Pairing' })
    }

    const environment = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(WorkspaceEnvironment),
    )(response.headers.get(environmentHeader))

    const bytes = Stream.fromReadableStream<Uint8Array, SshError>({
      evaluate: () => body,
      onError: () => new SshError({ reason: 'Pairing' }),
    })

    const text = yield* bytes.pipe(
      Stream.limitBytes(ByteSize.bytes(128), () =>
        Stream.fail(new SshError({ reason: 'Pairing' })),
      ),
      Stream.decodeText(),
      Stream.mkString,
    )

    const session = yield* decodeSession(text)

    return { environment, session, port: Number(url.port || 80) }
  },
  Effect.timeout('10 seconds'),
  Effect.mapError(
    (error) =>
      new SshError({ reason: error._tag === 'SchemaError' ? 'ServerOutdated' : 'Pairing' }),
  ),
)

export const pairSshWorkspace = (output: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    yield* requirePrivateDirectory(dirname(output))

    const { socket, environment } = yield* publishedServer(yield* localDatabase)

    if (!environment) {
      return yield* new SshError({ reason: 'Pairing' })
    }

    const { link } = yield* requestNodePairingAt(socket, environment.id)
    const url = new URL(Redacted.value(link))
    const code = Redacted.make(new URLSearchParams(url.hash.slice(1)).get('token') ?? '')
    const server = yield* redeemPairing(socket, url, code)

    if (server.environment.id !== environment.id) {
      return yield* new SshError({ reason: 'Pairing' })
    }

    const contents = yield* Schema.encodeEffect(pairing)({ ...server, socket })

    yield* fs.writeFileString(output, contents, { mode: 0o600, flag: 'wx' })
  }).pipe(
    Effect.timeout('10 seconds'),
    Effect.mapError(() => new SshError({ reason: 'Pairing' })),
  )
