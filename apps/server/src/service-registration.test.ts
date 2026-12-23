import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem, Option } from 'effect'
import type { Scope } from 'effect'

import { prepareRegistration } from './service-registration.ts'

const run = <A, E>(scenario: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  scenario.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'harness-service-' })
  const parent = join(home, 'systemd')
  const directory = join(parent, 'user')
  const file = join(directory, 'harness.service')

  return { fs, home, parent, directory, file }
})

const existingUnit = Effect.gen(function* () {
  const paths = yield* fixture
  const { fs, directory, file } = paths

  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

  yield* fs.writeFileString(file, 'original', { mode: 0o600 })

  return paths
})

test('only installation creates missing directories, privately and without writing the unit', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, parent, directory, file } = yield* fixture

      yield* Effect.flip(prepareRegistration(file, false))

      expect(yield* fs.exists(parent)).toBe(false)

      yield* prepareRegistration(file, true)

      expect((yield* fs.stat(parent)).mode & 0o777).toBe(0o700)
      expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o700)
      expect(yield* fs.exists(file)).toBe(false)
    }),
  )
})

test('accepts a trusted registration through both the platform temp home and its real path', async () => {
  await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()
      const file = join(home, 'Library', 'LaunchAgents', 'harness.plist')

      yield* prepareRegistration(file, true)

      yield* fs.writeFileString(file, 'original', { mode: 0o600 })

      yield* prepareRegistration(yield* fs.realPath(file), false)

      expect(yield* fs.readFileString(file)).toBe('original')
    }),
  )
})

test.each([0o770, 0o1777])(
  'rejects a writable ancestor with mode %i before creating directories',
  async (mode) => {
    await run(
      Effect.gen(function* () {
        const { fs, parent, directory, file } = yield* fixture

        yield* fs.makeDirectory(parent)

        yield* fs.chmod(parent, mode)

        const error = yield* Effect.flip(prepareRegistration(file, true))

        expect(error._tag).toBe('ServiceError')
        expect(yield* fs.exists(directory)).toBe(false)
      }),
    )
  },
)

test('rejects a replaceable unit even if its own mode is private', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, directory, file } = yield* existingUnit

      yield* fs.chmod(directory, 0o777)

      expect((yield* Effect.flip(prepareRegistration(file, true)))._tag).toBe('ServiceError')
      expect((yield* Effect.flip(prepareRegistration(file, false)))._tag).toBe('ServiceError')
      expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o777)
    }),
  )
})

test('rejects a writable unit in a trusted directory', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, file } = yield* existingUnit

      yield* fs.chmod(file, 0o620)

      expect((yield* Effect.flip(prepareRegistration(file, false)))._tag).toBe('ServiceError')
    }),
  )
})

test('does not create directories through a symlink to another trusted location', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, home, parent, file } = yield* fixture

      yield* fs.symlink(home, parent)

      expect((yield* Effect.flip(prepareRegistration(file, true)))._tag).toBe('ServiceError')
      expect(yield* fs.exists(join(home, 'user'))).toBe(false)
    }),
  )
})

test('rejects a symlink in place of a unit even when its target is missing', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, directory, file } = yield* fixture

      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

      yield* fs.symlink('missing', file)

      expect((yield* Effect.flip(prepareRegistration(file, true)))._tag).toBe('ServiceError')
    }),
  )
})

test.each(['parent', 'directory', 'file'] as const)('rejects a foreign-owned %s', async (entry) => {
  await run(
    Effect.gen(function* () {
      const paths = yield* existingUnit
      const { fs, file } = paths

      const foreign = yield* fs.realPath(paths[entry])
      const uid = Option.some((process.getuid?.() ?? 0) + 1)

      const error = yield* prepareRegistration(file, false).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          lstat: (path) =>
            fs.lstat(path).pipe(Effect.map((info) => (path === foreign ? { ...info, uid } : info))),
        }),
        Effect.flip,
      )

      expect(error._tag).toBe('ServiceError')
    }),
  )
})
