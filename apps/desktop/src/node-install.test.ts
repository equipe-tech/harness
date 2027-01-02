import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'
import type { PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { prepareNode } from './node-install.ts'

const artifact = {
  version: '0.0.0-dev',
  arch: 'aarch64',
  harness: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  rg: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
}

const remote =
  (
    exits: Readonly<Record<'discovery' | 'preflight' | 'upload', number>>,
    record: string,
    calls: Array<string>,
    beforeUpload: Effect.Effect<void, PlatformError.PlatformError>,
  ) =>
  (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
    ChildProcessSpawner.make((command) => {
      if (command._tag !== 'StandardCommand' || command.command !== '/usr/bin/ssh') {
        return Effect.die('Unexpected command')
      }

      const incoming = command.options.stdin !== 'ignore'
      const check = String(command.args.at(-1)).includes('node-info') ? 'discovery' : 'preflight'
      const call = incoming ? 'upload' : check

      calls.push(call)

      const script = incoming ? 'cat > "$1"; exit "$2"' : 'exit "$2"'

      return Effect.andThen(
        incoming ? beforeUpload : Effect.void,
        spawner.spawn(
          ChildProcess.make('/bin/sh', ['-c', script, 'node', record, String(exits[call])], {
            stdin: command.options.stdin,
          }),
        ),
      )
    })

const attempt = (
  discovery: number,
  upload = 0,
  harness = 'abc',
  rg = 'hello',
  rebuild = false,
  preflight = 0,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'install-' })
    const knownHosts = join(root, 'known_hosts')
    const manifest = join(root, 'manifest.json')
    const record = join(root, 'received')

    const route = {
      knownHosts,
      user: 'owner',
      host: '127.0.0.1',
      port: 22,
      identityFile: join(root, 'key'),
    }

    const calls: Array<string> = []

    yield* fs.makeDirectory(join(root, 'runtime'), { mode: 0o700 })

    yield* fs.writeFileString(knownHosts, '', { mode: 0o600 })

    yield* fs.writeFileString(manifest, JSON.stringify(artifact), { mode: 0o600 })

    yield* fs.writeFileString(join(root, 'harness'), harness, { mode: 0o700 })

    yield* fs.writeFileString(join(root, 'runtime', 'rg'), rg, { mode: 0o700 })

    const replace = Effect.gen(function* () {
      yield* fs.writeFileString(join(root, 'harness'), 'xyz')

      yield* fs.remove(join(root, 'runtime/rg'))

      yield* fs.writeFileString(join(root, 'runtime/rg'), 'other')
    })

    const error = yield* prepareNode(route, manifest).pipe(
      Effect.updateService(
        ChildProcessSpawner.ChildProcessSpawner,
        remote({ discovery, preflight, upload }, record, calls, rebuild ? replace : Effect.void),
      ),
      Effect.flip,
    )

    const received = (yield* fs.exists(record)) ? yield* fs.readFileString(record) : undefined

    return { reason: error.reason, calls, received }
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test.each([
  [21, 'ServerOutdated'],
  [23, 'Untrusted'],
  [24, 'Unavailable'],
  [255, 'Connection'],
  [0, 'ServerOutdated'],
] as const)('discovery exit %i cannot authorize an upload', async (exit, reason) => {
  expect(await attempt(exit)).toEqual({ reason, calls: ['discovery'], received: undefined })
})

test.each([
  [28, 'UserManager'],
  [1, 'Unavailable'],
  [255, 'Connection'],
] as const)(
  'a user manager check that exits with %i never opens an upload',
  async (exit, reason) => {
    expect(await attempt(20, 0, 'abc', 'hello', false, exit)).toEqual({
      reason,
      calls: ['discovery', 'preflight'],
      received: undefined,
    })
  },
)

test('both native files must match their trusted digests before the first byte is sent', async () => {
  const refused = {
    reason: 'Artifact' as const,
    calls: ['discovery', 'preflight'],
    received: undefined,
  }

  expect(await attempt(20, 0, 'changed')).toEqual(refused)

  expect(await attempt(20, 0, 'abc', 'changed')).toEqual(refused)
})

test.each([
  [0, 'InstallUnconfirmed'],
  [25, 'InstallFailed'],
  [26, 'Artifact'],
  [27, 'InstallUnconfirmed'],
  [28, 'UserManager'],
  [255, 'InstallUnconfirmed'],
] as const)('a missing receipt or failed transfer (%i) is never retried', async (exit, reason) => {
  expect(await attempt(20, exit)).toEqual({
    reason,
    calls: ['discovery', 'preflight', 'upload'],
    received: 'abchello',
  })
})

test('the upload uses the verified bytes even if a build edits and replaces the source files', async () => {
  expect(await attempt(20, 26, 'abc', 'hello', true)).toEqual({
    reason: 'Artifact',
    calls: ['discovery', 'preflight', 'upload'],
    received: 'abchello',
  })
})
