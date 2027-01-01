import { dirname, join } from 'node:path'

import { inspectUserFile, readPrivateFile } from '@harness/server/private-file'
import { Effect, FileSystem, Schema, Stream } from 'effect'

import { discoverNode, nodeCommand } from './node-discovery.ts'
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

const binary = Effect.fnUntraced(function* (path: string, expected: string, limit: number) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* inspectUserFile(path, false)

  if (!info) {
    return yield* invalid()
  }

  const size = Number(info.size)

  if (size === 0 || size > limit) {
    return yield* invalid()
  }

  const bytes = fs.stream(path, { bytesToRead: size })

  const hash = new Bun.CryptoHasher('sha256')

  yield* Stream.runForEach(bytes, (chunk) => Effect.sync(() => hash.update(chunk)))

  if (hash.digest('hex') !== expected) {
    return yield* invalid()
  }

  return { size, bytes }
})

const verifiedBuild = Effect.fnUntraced(function* (path: string) {
  yield* inspectUserFile(path, false)

  const text = new TextDecoder().decode(yield* readPrivateFile(path))
  const build = yield* Schema.decodeUnknownEffect(manifest)(text, { onExcessProperty: 'error' })
  const directory = dirname(path)
  const harness = yield* binary(join(directory, 'harness'), build.harness, 320 * 1024 * 1024)
  const rg = yield* binary(join(directory, 'runtime', 'rg'), build.rg, 32 * 1024 * 1024)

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
  `set -eu
umask 077
unset HARNESS_DATABASE HARNESS_PORT
[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = '${build.arch}' ] || exit 21
if command -v harness >/dev/null; then exit 24; fi
PATH=/usr/bin:/bin
export PATH
safe() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %u "$1")" = "$(id -u)" ] &&
    [ "$((0$(stat -c %a "$1") & 022))" = 0 ]
}
safe "$HOME" || exit 23
root="$HOME/.harness"
if [ ! -e "$root" ]; then mkdir "$root"; fi
safe "$root" || exit 23
cd "$root"
for path in node threads.sqlite threads.sqlite.* threads.sqlite-*; do
  [ "$path" = threads.sqlite.service-lock ] && continue
  [ ! -e "$path" ] && [ ! -L "$path" ] || exit 24
done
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
[ -x /usr/bin/systemctl ] && [ -x /usr/bin/busctl ] && systemctl --user show --property=Version --value >/dev/null || exit 25
mv -Tn "$stage" node
[ ! -e "$stage" ] || exit 24
trap - EXIT HUP INT TERM
stage=node
owns || exit 27
result=0
reply=$(node/harness service provision) || result=$?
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
])

const install = Effect.fnUntraced(function* (ssh: typeof SshRoute.Type, manifestPath: string) {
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
})

export const prepareNode = (ssh: typeof SshRoute.Type, manifestPath: string) =>
  discoverNode(ssh).pipe(
    Effect.map(({ environment }) => ({ installed: false, environment })),
    Effect.catchIf(
      ({ reason }) => reason === 'NotInstalled',
      () => install(ssh, manifestPath),
    ),
  )
