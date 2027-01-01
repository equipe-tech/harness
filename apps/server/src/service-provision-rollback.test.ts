import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { serverOwnerFile } from '@harness/contracts/server-state'
import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { Deferred, Effect, Fiber, FileSystem, Option, PlatformError } from 'effect'

import { fixture, rejected, run } from './service-provision.fixture.ts'

test('rolls back the published unit and reservation when creating the login link fails', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, database, file, wants, provision } = yield* fixture
      let published = false

      const failure = yield* provision({ start: Effect.die('Started without a login link') }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          symlink: (from, to) =>
            Effect.gen(function* () {
              if (from !== file || to !== wants) {
                return yield* fs.symlink(from, to)
              }

              published = yield* fs.exists(file)

              return yield* PlatformError.systemError({
                _tag: 'PermissionDenied',
                module: 'FileSystem',
                method: 'symlink',
                pathOrDescriptor: wants,
              })
            }),
        }),
        Effect.flip,
      )

      expect(published).toBe(true)
      expect(failure.rolledBack).toBe(true)
      expect(yield* fs.exists(file)).toBe(false)
      expect(yield* fs.exists(wants)).toBe(false)
      expect(yield* fs.exists(database)).toBe(false)
    }),
  )
})

const asForeground = <A, E, R>(database: string, task: Effect.Effect<A, E, R>) =>
  Effect.flatMap(SqliteFileLock, (owner) => owner.exclusive(() => task)).pipe(
    Effect.provide(SqliteFileLock.layer(serverOwnerFile(database), 0)),
  )

test('excludes foreground initialization through the unlink of the reservation', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, database, provision } = yield* fixture
      let contender = 'not attempted'

      const initialize = Effect.sync(() => {
        using db = new Database(database)

        db.run('CREATE TABLE foreground (id INTEGER PRIMARY KEY)')
      })

      const failure = yield* provision({ start: rejected }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: (path, options) =>
            Effect.gen(function* () {
              if (path === database) {
                contender = yield* asForeground(database, initialize).pipe(
                  Effect.match({
                    onFailure: (error) => error.reason,
                    onSuccess: () => 'initialized',
                  }),
                )
              }

              yield* fs.remove(path, options)
            }),
        }),
        Effect.flip,
      )

      expect({ contender, removed: !(yield* fs.exists(database)) }).toEqual({
        contender: 'Timeout',
        removed: true,
      })

      expect(failure.rolledBack).toBe(true)
      expect((yield* fs.stat(serverOwnerFile(database))).nlink).toEqual(Option.some(1n))

      yield* asForeground(database, Effect.void)
    }),
  )
})

const atOwnerAcquisition = (
  { fs, home, database, provision }: Effect.Success<typeof fixture>,
  compete: Effect.Effect<void, PlatformError.PlatformError>,
) =>
  provision({ start: rejected }).pipe(
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      makeDirectory: (path, options) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path, options)

          if (path === home && (yield* fs.exists(serverOwnerFile(database)))) {
            yield* compete
          }
        }),
    }),
    Effect.flip,
  )

test('leaves the empty reservation when a foreground owner takes the lock first', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* fixture
      const { fs, database } = scenario
      const acquiring = yield* Deferred.make<void>()
      const held = yield* Deferred.make<void>()

      const pending = yield* atOwnerAcquisition(
        scenario,
        Deferred.succeed(acquiring, undefined).pipe(Effect.andThen(Deferred.await(held))),
      ).pipe(Effect.forkChild)

      yield* Deferred.await(acquiring)

      const failure = yield* asForeground(
        database,
        Deferred.succeed(held, undefined).pipe(Effect.andThen(Fiber.join(pending))),
      )

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.readFileString(database)).toBe('')
    }),
  )
})

test('preserves data initialized between the last preflight and owner acquisition', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* fixture
      const { fs, database } = scenario
      const failure = yield* atOwnerAcquisition(scenario, fs.writeFileString(database, 'new data'))

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.readFileString(database)).toBe('new data')
    }),
  )
})

test('preserves a different empty inode that replaces the reservation during lock acquisition', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* fixture
      const { fs, home, database } = scenario
      const replacement = join(home, 'replacement')

      yield* fs.writeFileString(replacement, '')

      const original = yield* fs.stat(replacement)
      const failure = yield* atOwnerAcquisition(scenario, fs.rename(replacement, database))

      expect(failure.rolledBack).toBe(false)
      expect((yield* fs.stat(database)).ino).toEqual(original.ino)
    }),
  )
})

test('preserves a reservation that gains a second hard link during lock acquisition', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* fixture
      const { fs, home, database } = scenario
      const other = join(home, 'other')
      const failure = yield* atOwnerAcquisition(scenario, fs.link(database, other))

      expect(failure.rolledBack).toBe(false)
      expect((yield* fs.stat(database)).ino).toEqual((yield* fs.stat(other)).ino)
    }),
  )
})

test('checks for new database sidecars under the owner lock', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* fixture
      const { fs, database } = scenario
      const wal = `${database}-wal`
      const failure = yield* atOwnerAcquisition(scenario, fs.writeFileString(wal, 'new data'))

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.readFileString(database)).toBe('')
      expect(yield* fs.readFileString(wal)).toBe('new data')
    }),
  )
})

test('does not replace a dangling owner link that arrives during publication', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, database, home, provision } = yield* fixture
      const owner = serverOwnerFile(database)
      const target = join(home, 'unrelated')

      const failure = yield* provision({ start: rejected }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          link: (from, to) =>
            to === owner
              ? fs.symlink(target, owner).pipe(Effect.andThen(fs.link(from, to)))
              : fs.link(from, to),
        }),
        Effect.flip,
      )

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.readLink(owner)).toBe(target)
      expect(yield* fs.exists(target)).toBe(false)
      expect(yield* fs.readFileString(database)).toBe('')
    }),
  )
})

test('rejects a foreign owner journal before opening the published lock', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, database, provision } = yield* fixture
      const owner = serverOwnerFile(database)
      const journal = `${owner}-journal`

      const failure = yield* provision({ start: rejected }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          link: (from, to) =>
            to === owner
              ? fs.link(from, to).pipe(Effect.andThen(fs.writeFileString(journal, 'other journal')))
              : fs.link(from, to),
        }),
        Effect.flip,
      )

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.readFileString(journal)).toBe('other journal')
      expect(yield* fs.readFileString(database)).toBe('')
    }),
  )
})

test('rejects lock contents from another rollback even on the reserved inode', async () => {
  await run(
    Effect.gen(function* () {
      const other = yield* fixture
      const scenario = yield* fixture
      const { fs, database } = scenario

      yield* Effect.flip(other.provision({ start: rejected }))

      const foreign = yield* fs.readFile(serverOwnerFile(other.database))
      const owner = serverOwnerFile(database)
      const failure = yield* atOwnerAcquisition(scenario, fs.writeFile(owner, foreign))

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.readFileString(database)).toBe('')
      expect(yield* fs.readFile(owner)).toEqual(foreign)
    }),
  )
})

test.each(['link', 'symlink'] as const)(
  'preserves the empty target of a %s that replaces the owner lock just before opening',
  async (method) => {
    await run(
      Effect.gen(function* () {
        const scenario = yield* fixture
        const { fs, database, home } = scenario
        const target = join(home, 'unrelated')
        const owner = serverOwnerFile(database)

        yield* fs.writeFileString(target, '')

        const failure = yield* atOwnerAcquisition(
          scenario,
          fs.rename(owner, join(home, 'original')).pipe(Effect.andThen(fs[method](target, owner))),
        )

        expect(failure.rolledBack).toBe(false)
        expect(yield* fs.readFileString(database)).toBe('')
        expect(Number((yield* fs.stat(target)).size)).toBe(0)
        expect((yield* fs.stat(owner)).ino).toEqual((yield* fs.stat(target)).ino)
      }),
    )
  },
)
