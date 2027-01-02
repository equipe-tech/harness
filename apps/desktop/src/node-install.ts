import { dirname, join } from 'node:path'

import { inspectUserFile, readPrivateFile } from '@harness/server/private-file'
import { ByteSize, Effect, FileSystem, Option, Schema, Stream } from 'effect'

import { discoverNode, nodeCommand } from './node-discovery.ts'
import { nodePaths } from './node-shell.ts'
import { SshError } from './ssh-pairing.ts'
import type { SshRoute } from './ssh-pairing.ts'

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))

const manifest = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+[\w.-]{0,96}$/u)),
    arch: Schema.Literals(['aarch64', 'x86_64']),
    harness: digest,
    rg: digest,
  }),
)

const invalid = () => new SshError({ reason: 'Artifact' })
const uncertain = () => new SshError({ reason: 'InstallUnconfirmed' })

const requireUserManager = `[ -x /usr/bin/systemctl ] && [ -x /usr/bin/busctl ] && systemctl --user show --property=Version --value >/dev/null || exit 28`

const chunks = (file: FileSystem.File) =>
  Stream.unfold(0, (position) =>
    file
      .readAlloc(64 * 1024, { position: BigInt(position) })
      .pipe(
        Effect.map((next) =>
          Option.isSome(next) ? ([next.value, position + next.value.length] as const) : undefined,
        ),
      ),
  )

const openBinary = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const trusted = yield* inspectUserFile(path, false)

  if (!trusted || Option.isNone(trusted.ino)) {
    return yield* invalid()
  }

  const source = yield* fs.open(path, { flag: 'r', noFollow: true })
  const info = yield* source.stat

  if (
    !Option.contains(info.ino, trusted.ino.value) ||
    info.dev !== trusted.dev ||
    info.type !== 'File' ||
    info.mode !== trusted.mode ||
    !Option.contains(info.uid, Option.getOrThrow(trusted.uid))
  ) {
    return yield* invalid()
  }

  return { source, info }
})

const binary = Effect.fnUntraced(function* (
  path: string,
  expected: string,
  limit: number,
  snapshot: string,
) {
  const fs = yield* FileSystem.FileSystem
  const { source, info } = yield* openBinary(path)
  const size = Number(info.size)

  if (size === 0 || size > limit) {
    return yield* invalid()
  }

  const draft = yield* fs.open(snapshot, { flag: 'wx+', noFollow: true, mode: 0o600 })

  yield* fs.remove(snapshot)

  const hash = new Bun.CryptoHasher('sha256')

  yield* chunks(source).pipe(
    Stream.mapError(invalid),
    Stream.limitBytes(ByteSize.bytes(size), () => Stream.fail(invalid())),
    Stream.runForEach((chunk) => {
      hash.update(chunk)

      return draft.writeAll(chunk)
    }),
  )

  if ((yield* draft.stat).size !== info.size || hash.digest('hex') !== expected) {
    return yield* invalid()
  }

  return { size, bytes: chunks(draft) }
})

const verifiedBuild = Effect.fnUntraced(function* (path: string) {
  yield* inspectUserFile(path, false)

  const text = new TextDecoder().decode(yield* readPrivateFile(path))
  const build = yield* Schema.decodeUnknownEffect(manifest)(text, { onExcessProperty: 'error' })
  const directory = dirname(path)
  const fs = yield* FileSystem.FileSystem
  const staging = yield* fs.makeTempDirectoryScoped()

  const harness = yield* binary(
    join(directory, 'harness'),
    build.harness,
    320 * 1024 * 1024,
    join(staging, 'harness'),
  )

  const rg = yield* binary(
    join(directory, 'runtime', 'rg'),
    build.rg,
    32 * 1024 * 1024,
    join(staging, 'rg'),
  )

  return {
    build,
    harnessSize: harness.size,
    rgSize: rg.size,
    input: Stream.concat(harness.bytes, rg.bytes),
  }
}, Effect.mapError(invalid))

const provision = ({
  build,
  harnessSize,
  rgSize,
}: Effect.Success<ReturnType<typeof verifiedBuild>>) =>
  `${nodePaths}
umask 077
[ "$(uname -m)" = '${build.arch}' ] || exit 21
${requireUserManager}
if (PATH="$account_path"; command -v harness >/dev/null); then exit 24; fi
if [ ! -e "$root" ]; then mkdir "$root"; fi
[ -d "$root" ] && safe "$root" || exit 23
fresh
cd "$root"
stage=$(mktemp -d .prepare.XXXXXXXXXX)
identity=$(stat -c %d:%i "$stage")
owns() {
  [ ! -L "$stage" ] && [ ! -L "$stage/runtime" ] && [ "$(stat -c %d:%i "$stage")" = "$identity" ]
}
cleanup() {
  owns || exit 27
  rm -f "$stage/harness" "$stage/runtime/rg"
  rmdir "$stage/runtime" "$stage" 2>/dev/null || :
}
trap cleanup EXIT
trap 'exit 25' HUP INT TERM
mkdir "$stage/runtime"
head -c ${harnessSize} > "$stage/harness"
head -c ${rgSize} > "$stage/runtime/rg"
verify() {
  actual=$(sha256sum "$1")
  [ "$actual" = "$2  $1" ] || exit 26
}
verify "$stage/harness" '${build.harness}'
verify "$stage/runtime/rg" '${build.rg}'
chmod 700 "$stage/harness" "$stage/runtime/rg"
[ "$("$stage/harness" --version)" = 'harness v${build.version}' ] || exit 26
mv -Tn "$stage" node
[ ! -e "$stage" ] || exit 24
trap - EXIT HUP INT TERM
stage=node
owns || exit 27
result=0
reply=$(PATH="$account_path" node/harness service provision) || result=$?
if [ "$result" = 0 ] && [ "$reply" = HARNESS_SERVICE_PROVISIONED ]; then
  printf '%s' "$reply"
elif [ "$result" = 10 ] && [ "$reply" = HARNESS_SERVICE_ROLLED_BACK ] && owns; then
  verify node/harness '${build.harness}'
  verify node/runtime/rg '${build.rg}'
  cleanup
  [ ! -e node ] || exit 27
  exit 25
else
  exit 27
fi`

const failures = new Map<number, SshError['reason']>([
  [21, 'ServerOutdated'],
  [23, 'Untrusted'],
  [24, 'Unavailable'],
  [25, 'InstallFailed'],
  [26, 'Artifact'],
  [28, 'UserManager'],
])

const checkUserManager = Effect.fnUntraced(
  function* (ssh: typeof SshRoute.Type) {
    const { exit } = yield* nodeCommand(
      ssh,
      `PATH=/usr/bin:/bin\nexport PATH\n${requireUserManager}`,
    )

    if (exit !== 0) {
      return yield* new SshError({ reason: failures.get(exit) ?? 'Unavailable' })
    }
  },
  Effect.timeout('12 seconds'),
  Effect.catchTag('TimeoutError', () => Effect.fail(new SshError({ reason: 'Timeout' }))),
)

const install = Effect.fnUntraced(function* (ssh: typeof SshRoute.Type, manifestPath: string) {
  yield* checkUserManager(ssh)

  const artifact = yield* verifiedBuild(manifestPath)

  const { exit, output } = yield* nodeCommand(ssh, provision(artifact), artifact.input).pipe(
    Effect.timeout('4 minutes'),
    Effect.mapError((error) =>
      error._tag === 'SshError' &&
      ['Configuration', 'HostKey', 'Authentication'].includes(error.reason)
        ? error
        : uncertain(),
    ),
  )

  if (exit !== 0 || output !== 'HARNESS_SERVICE_PROVISIONED') {
    return yield* new SshError({ reason: failures.get(exit) ?? 'InstallUnconfirmed' })
  }

  const { environment } = yield* discoverNode(ssh).pipe(Effect.mapError(uncertain))

  return { installed: true, environment }
}, Effect.scoped)

export const prepareNode = (ssh: typeof SshRoute.Type, manifestPath: string) =>
  discoverNode(ssh).pipe(
    Effect.map(({ environment }) => ({ installed: false, environment })),
    Effect.catchIf(
      ({ reason }) => reason === 'NotInstalled',
      () => install(ssh, manifestPath),
    ),
  )
