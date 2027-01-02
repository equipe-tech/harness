import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { nodeLinger } from './node-availability.ts'

const linger = (loginctl: string | undefined, exit?: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'linger-' })
    const bin = join(home, 'bin')
    const knownHosts = join(home, 'known_hosts')

    yield* fs.makeDirectory(bin)

    yield* fs.symlink('/usr/bin/id', join(bin, 'id'))

    yield* fs.writeFileString(knownHosts, '', { mode: 0o600 })

    if (loginctl) {
      yield* fs.writeFileString(join(bin, 'loginctl'), `#!/bin/sh\n${loginctl}`, { mode: 0o700 })
    }

    const route = { user: 'owner', host: '127.0.0.1', port: 22, identityFile: home, knownHosts }

    const shell = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
      ChildProcessSpawner.make((command) => {
        if (command._tag !== 'StandardCommand' || command.command !== '/usr/bin/ssh') {
          return Effect.die('Unexpected command')
        }

        const script = String(command.args.at(-1))

        const body = exit === undefined ? script.replace('/usr/bin:/bin', bin) : `exit ${exit}`

        return spawner.spawn(ChildProcess.make('/bin/sh', ['-c', body]))
      })

    return yield* nodeLinger(route).pipe(
      Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, shell),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const expectedCall = '[ "$*" = "show-user $(id -u) --property=Linger --value" ] || exit 9'

test('the node reports the lingering policy of its own user', async () => {
  expect(await linger(`${expectedCall}\necho yes`)).toBe('Enabled')

  expect(await linger(`${expectedCall}\necho no`)).toBe('Disabled')
})

test('a node without loginctl, an unknown user or a lost connection leaves lingering unverified', async () => {
  expect(await linger(undefined)).toBe('Unknown')

  expect(await linger('echo yes\nexit 1')).toBe('Unknown')

  expect(await linger(undefined, 255)).toBe('Unknown')
})
