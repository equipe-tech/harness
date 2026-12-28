import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'

import { DirectoryInstructions } from './directory-instructions.ts'

const start = Effect.forkChild({ startImmediately: true })

test('siblings share one physical parent lookup and follow retargeted links on the next read', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    const packages = join(root, 'packages')
    const app = join(packages, 'app')
    const lib = join(root, 'lib')
    const link = join(root, 'link')
    const lookups: Array<string> = []
    const checked = yield* Deferred.make<void>()
    let entries = 0

    yield* fs.makeDirectory(packages)

    yield* fs.writeFileString(join(packages, 'AGENTS.md'), 'Outer')

    yield* fs.makeDirectory(join(root, 'other'))

    yield* fs.writeFileString(join(root, 'other', 'AGENTS.md'), 'Other')

    for (const directory of [app, lib]) {
      yield* fs.makeDirectory(directory)

      yield* fs.writeFileString(join(directory, 'AGENTS.md'), 'Rules')

      yield* fs.writeFileString(join(directory, 'a.ts'), '')
    }

    yield* fs.writeFileString(join(app, 'b.ts'), '')

    yield* fs.symlink(app, link)

    yield* Effect.gen(function* () {
      const { find } = yield* DirectoryInstructions
      const paths = ['link/a.ts', 'other', join(link, 'b.ts')]

      expect(yield* find(root, paths)).toEqual([
        { path: 'packages/AGENTS.md', text: 'Outer' },
        { path: 'packages/app/AGENTS.md', text: 'Rules' },
        { path: 'other/AGENTS.md', text: 'Other' },
      ])

      expect(lookups).toEqual([link])

      yield* fs.remove(link)

      yield* fs.symlink(lib, link)

      yield* fs.symlink(join(app, 'b.ts'), join(lib, 'b.ts'))

      expect(yield* find(root, paths)).toEqual([
        { path: 'lib/AGENTS.md', text: 'Rules' },
        { path: 'other/AGENTS.md', text: 'Other' },
        { path: 'packages/AGENTS.md', text: 'Outer' },
        { path: 'packages/app/AGENTS.md', text: 'Rules' },
      ])

      expect(yield* find(root, ['link/old/a.ts', 'link/old/b.ts'])).toEqual([
        { path: 'lib/AGENTS.md', text: 'Rules' },
      ])
    }).pipe(
      Effect.provide(DirectoryInstructions.layer),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        lstat: (path) =>
          fs.lstat(path).pipe(
            Effect.tap(() => {
              entries += 1

              return entries === 2 ? Deferred.succeed(checked, undefined) : Effect.void
            }),
          ),
        realPath: (path) =>
          Effect.suspend(() => {
            if (path === link || dirname(path) === link) {
              lookups.push(path)
            }

            return path === link
              ? Effect.andThen(Deferred.await(checked), fs.realPath(path))
              : fs.realPath(path)
          }),
      }),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('a later sibling sees a parent link replaced during the same lookup', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    const link = join(root, 'current')
    const replaced = yield* Deferred.make<void>()

    for (const name of ['app', 'lib']) {
      const directory = join(root, name)

      yield* fs.makeDirectory(directory)

      yield* fs.writeFileString(join(directory, 'AGENTS.md'), name)

      yield* fs.writeFileString(join(directory, 'a.ts'), '')

      yield* fs.writeFileString(join(directory, 'b.ts'), '')
    }

    yield* fs.symlink(join(root, 'app'), link)

    const rotate = Effect.gen(function* () {
      yield* fs.remove(link)

      yield* fs.symlink(join(root, 'lib'), link)

      yield* Deferred.succeed(replaced, undefined)
    })

    const found = yield* Effect.flatMap(DirectoryInstructions, ({ find }) =>
      find(root, ['current/a.ts', 'current/b.ts']),
    ).pipe(
      Effect.provide(DirectoryInstructions.layer),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        lstat: (path) =>
          path === join(link, 'b.ts')
            ? Effect.andThen(Deferred.await(replaced), fs.lstat(path))
            : fs.lstat(path),
        realPath: (path) =>
          fs
            .realPath(path)
            .pipe(
              Effect.tap((real) =>
                path === link && real === join(root, 'app') ? rotate : Effect.void,
              ),
            ),
      }),
    )

    expect(found).toEqual([
      { path: 'app/AGENTS.md', text: 'app' },
      { path: 'lib/AGENTS.md', text: 'lib' },
    ])
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('a concurrent request sees an edit made after the first read', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    const file = join(root, 'app', 'AGENTS.md')
    const read = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()

    yield* fs.makeDirectory(join(root, 'app'))

    yield* fs.writeFileString(file, 'First')

    const results = yield* Effect.gen(function* () {
      const { find } = yield* DirectoryInstructions
      const before = yield* start(find(root, ['app']))

      yield* Deferred.await(read)

      yield* fs.writeFileString(file, 'Second')

      const after = yield* start(find(root, ['app']))

      yield* Deferred.succeed(release, undefined)

      return yield* Fiber.joinAll([before, after])
    }).pipe(
      Effect.provide(DirectoryInstructions.layer),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        open: (path, options) =>
          fs
            .open(path, options)
            .pipe(
              Effect.tap(() =>
                Effect.addFinalizer(() =>
                  Effect.andThen(Deferred.succeed(read, undefined), Deferred.await(release)),
                ),
              ),
            ),
      }),
    )

    expect(results).toEqual([
      [{ path: 'app/AGENTS.md', text: 'First' }],
      [{ path: 'app/AGENTS.md', text: 'Second' }],
    ])
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('parallel reads respect the working directory and requested path order', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { find } = yield* DirectoryInstructions
    const left = yield* fs.makeTempDirectoryScoped()
    const right = yield* fs.makeTempDirectoryScoped()

    for (const [root, app, text] of [
      [left, 'api', 'Left API'],
      [left, 'web', 'Left web'],
      [right, 'api', 'Right API'],
    ] as const) {
      yield* fs.makeDirectory(join(root, app))

      yield* fs.writeFileString(join(root, app, 'AGENTS.md'), text)
    }

    const results = yield* Effect.all(
      [find(left, ['api', 'web']), find(left, ['web', 'api']), find(right, ['api', 'web'])],
      { concurrency: 'unbounded' },
    )

    expect(results).toEqual([
      [
        { path: 'api/AGENTS.md', text: 'Left API' },
        { path: 'web/AGENTS.md', text: 'Left web' },
      ],
      [
        { path: 'web/AGENTS.md', text: 'Left web' },
        { path: 'api/AGENTS.md', text: 'Left API' },
      ],
      [{ path: 'api/AGENTS.md', text: 'Right API' }],
    ])
  }).pipe(
    Effect.provide(DirectoryInstructions.layer),
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
