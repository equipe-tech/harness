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
    const app = join(root, 'app')
    const lib = join(root, 'lib')
    const link = join(root, 'link')
    const lookups: Array<string> = []

    for (const directory of [app, lib]) {
      yield* fs.makeDirectory(directory)

      yield* fs.writeFileString(join(directory, 'AGENTS.md'), 'Rules')

      yield* fs.writeFileString(join(directory, 'a.ts'), '')
    }

    yield* fs.writeFileString(join(app, 'b.ts'), '')

    yield* fs.symlink(app, link)

    yield* Effect.gen(function* () {
      const { find } = yield* DirectoryInstructions
      const paths = ['link/a.ts', join(link, 'b.ts')]

      expect(yield* find(root, paths)).toEqual([{ path: 'app/AGENTS.md', text: 'Rules' }])
      expect(lookups).toEqual([link])

      yield* fs.remove(link)

      yield* fs.symlink(lib, link)

      yield* fs.symlink(join(app, 'b.ts'), join(lib, 'b.ts'))

      expect(yield* find(root, paths)).toEqual([
        { path: 'lib/AGENTS.md', text: 'Rules' },
        { path: 'app/AGENTS.md', text: 'Rules' },
      ])

      lookups.length = 0

      expect(yield* find(root, ['link/old/a.ts', 'link/old/b.ts'])).toEqual([
        { path: 'lib/AGENTS.md', text: 'Rules' },
      ])

      expect(lookups.filter((path) => path === link)).toEqual([link])
    }).pipe(
      Effect.provide(DirectoryInstructions.layer),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        realPath: (path) =>
          Effect.suspend(() => {
            if (path === link || dirname(path) === link) {
              lookups.push(path)
            }

            return fs.realPath(path)
          }),
      }),
    )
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
