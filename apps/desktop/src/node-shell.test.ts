import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, FileSystem, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { startPublishedNode } from '../../server/src/environment-node.fixture.ts'
import { discoverNode } from './node-discovery.ts'
import { prepareNode } from './node-install.ts'

const linux = test.skipIf(process.platform !== 'linux')

const remote = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'remote-' })
  const client = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'local-' })
  const root = join(home, '.harness')
  const directory = join(root, 'node')
  const binary = join(directory, 'harness')
  const database = join(root, 'threads.sqlite')
  const marker = join(home, 'executed')
  const bin = join(home, '.local/bin')
  const path = `${bin}:/usr/bin:/bin`

  const route = {
    user: 'owner',
    host: '127.0.0.1',
    port: 22,
    identityFile: join(home, 'key'),
    knownHosts: join(client, 'known_hosts'),
  }

  yield* fs.makeDirectory(root, { mode: 0o700 })

  yield* fs.writeFileString(route.knownHosts, '', { mode: 0o600 })

  const shell =
    (corrupt = false, managed: 'Always' | 'BeforeUpload' | 'Never' = 'Always') =>
    (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
      ChildProcessSpawner.make((command) => {
        if (command._tag !== 'StandardCommand' || command.command !== '/usr/bin/ssh') {
          return Effect.die('Unexpected command')
        }

        const script = command.args.at(-1)
        const input = command.options.stdin

        if (typeof script !== 'string' || !script) {
          return Effect.die('No remote command')
        }

        const upload = Stream.isStream(input)
        const userManager = upload ? managed === 'Always' : managed !== 'Never'

        const stdin =
          upload && corrupt
            ? Stream.map(input, (chunk) => {
                const bytes = chunk.slice()

                if (bytes.at(-1) === 33) {
                  bytes[bytes.length - 1] = 63
                }

                return bytes
              })
            : input

        return spawner.spawn(
          ChildProcess.make(
            '/bin/sh',
            ['-c', userManager ? script.replace(/^.*systemctl --user show.*$/mu, ':') : script],
            {
              stdin,
              env: {
                TEST_BUN: process.execPath,
                TEST_CLI: join(import.meta.dir, '../../cli/src/main.ts'),
                HOME: home,
                PATH: path,
                SSH_CONNECTION: 'test',
                XDG_RUNTIME_DIR: home,
                DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null',
              },
              extendEnv: false,
            },
          ),
        )
      })

  const probe = discoverNode(route).pipe(
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, shell()),
  )

  const manifest = join(home, 'manifest.json')

  const install = (corrupt: boolean, managed?: 'BeforeUpload' | 'Never') =>
    prepareNode(route, manifest).pipe(
      Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, shell(corrupt, managed)),
      Effect.flip,
    )

  return {
    fs,
    home,
    root,
    directory,
    binary,
    database,
    marker,
    bin,
    path,
    probe,
    install,
    manifest,
  }
})

const scenario = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    Effect.Services<typeof remote> | ChildProcessSpawner.ChildProcessSpawner
  >,
) => effect.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

const launcher = `#!/bin/sh
exec "$TEST_BUN" --no-env-file --no-install "$TEST_CLI" "$@"`

linux('the discovery shell recognizes the real CLI help and probes its running node', async () => {
  await scenario(
    Effect.gen(function* () {
      const { fs, database, probe, binary, directory, bin } = yield* remote

      const { state } = yield* startPublishedNode(
        database,
        crypto.getRandomValues(new Uint8Array(32)),
      )

      const expected = {
        environment: state.environment,
        socket: state.socket,
        port: Number(new URL(state.url).port),
      }

      yield* fs.makeDirectory(directory)

      yield* fs.writeFileString(binary, launcher, { mode: 0o700 })

      expect(yield* probe).toEqual(expected)

      yield* fs.makeDirectory(bin, { recursive: true })

      yield* fs.rename(binary, join(bin, 'harness'))

      expect(yield* probe).toEqual(expected)
    }),
  )
})

linux('the probe preserves partial installations instead of offering an upload', async () => {
  await scenario(
    Effect.gen(function* () {
      const { fs, database, probe, directory, binary } = yield* remote

      const failure = probe.pipe(
        Effect.flip,
        Effect.map(({ reason }) => reason),
      )

      expect(yield* failure).toBe('NotInstalled')

      for (const suffix of ['.server-owner', '.session-key', '-wal', '.server.json']) {
        if (suffix === '.session-key' || suffix === '.server-owner') {
          yield* fs.writeFileString(database + suffix, 'existing')
        } else {
          yield* fs.symlink('gone', database + suffix)
        }

        expect(yield* failure).toBe('Unavailable')

        yield* fs.remove(database + suffix)
      }

      yield* fs.symlink('missing', directory)

      expect(yield* failure).toBe('Unavailable')

      yield* fs.remove(directory)

      yield* fs.makeDirectory(directory)

      yield* fs.symlink('missing', binary)

      expect(yield* failure).toBe('Unavailable')
    }),
  )
})

linux('an untrusted private CLI or its ancestors cannot run even for --help', async () => {
  await scenario(
    Effect.gen(function* () {
      const { fs, home, root, directory, binary, marker, probe } = yield* remote
      const target = join(home, 'other')
      const command = '#!/bin/sh\ntouch "$HOME/executed"\nexit 1'

      const failure = probe.pipe(
        Effect.flip,
        Effect.map(({ reason }) => reason),
      )

      yield* fs.writeFileString(target, command, { mode: 0o700 })

      yield* fs.makeDirectory(directory)

      yield* fs.symlink(target, binary)

      expect(yield* failure).toBe('Untrusted')

      yield* fs.remove(binary)

      yield* fs.writeFileString(binary, command, { mode: 0o700 })

      for (const file of [binary, directory, root, home]) {
        yield* fs.chmod(file, 0o770)

        expect(yield* failure).toBe('Untrusted')

        yield* fs.chmod(file, 0o700)
      }

      expect(yield* fs.exists(marker)).toBe(false)
    }),
  )
})

const digest = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex')

const upload = Effect.gen(function* () {
  const fixture = yield* remote
  const { home, fs, manifest } = fixture

  const harness = `#!/bin/sh
echo "$PATH" > "$HOME/executed"
if [ "$1" = --version ]; then
  echo 'harness v0.0.1'
  exit 0
fi
[ "$*" = 'service provision' ] || exit 1
echo "$PATH" > "$HOME/service-path"
echo HARNESS_SERVICE_ROLLED_BACK
exit 10`

  const rg = 'runtime!'

  yield* fs.makeDirectory(join(home, 'runtime'))

  yield* fs.writeFileString(join(home, 'harness'), harness, { mode: 0o700 })

  yield* fs.writeFileString(join(home, 'runtime/rg'), rg, { mode: 0o700 })

  yield* fs.writeFileString(
    manifest,
    JSON.stringify({
      version: '0.0.1',
      arch: process.arch === 'arm64' ? 'aarch64' : 'x86_64',
      harness: digest(harness),
      rg: digest(rg),
    }),
    { mode: 0o600 },
  )

  return fixture
})

linux('a same-length corrupted rg upload cannot execute the staged CLI', async () => {
  await scenario(
    Effect.gen(function* () {
      const { fs, root, marker, directory, install } = yield* upload

      expect((yield* install(true)).reason).toBe('Artifact')
      expect(yield* fs.exists(marker)).toBe(false)
      expect(yield* fs.exists(directory)).toBe(false)
      expect(yield* fs.readDirectory(root)).toEqual([])
    }),
  )
})

linux.each(['Never', 'BeforeUpload'] as const)(
  'user manager reachable: %s. Without it during provisioning, the node stores and runs nothing',
  async (managed) => {
    await scenario(
      Effect.gen(function* () {
        const { fs, root, marker, install } = yield* upload

        expect((yield* install(false, managed)).reason).toBe('UserManager')
        expect(yield* fs.exists(marker)).toBe(false)
        expect(yield* fs.readDirectory(root)).toEqual([])
      }),
    )
  },
)

linux('native provisioning receives the account path rather than the installer path', async () => {
  await scenario(
    Effect.gen(function* () {
      const { fs, home, path, install } = yield* upload

      expect((yield* install(false)).reason).toBe('InstallFailed')
      expect(yield* fs.readFileString(join(home, 'service-path'))).toBe(path + '\n')
    }),
  )
})
