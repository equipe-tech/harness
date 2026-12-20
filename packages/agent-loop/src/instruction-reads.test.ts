import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'

import { DirectoryInstructions } from './directory-instructions.ts'

const start = Effect.forkChild({ startImmediately: true })

test('a slow directory keeps its place when a later instruction file finishes first', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    const first = join(root, 'web', 'AGENTS.md')
    const second = join(root, 'api', 'AGENTS.md')
    const read = yield* Deferred.make<void>()

    yield* fs.makeDirectory(join(root, 'web'))

    yield* fs.makeDirectory(join(root, 'api'))

    yield* fs.writeFileString(first, 'Web rules')

    yield* fs.writeFileString(second, 'API rules')

    const found = yield* DirectoryInstructions.use(({ find }) => find(root, ['web', 'api'])).pipe(
      Effect.provide(DirectoryInstructions.layer),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        realPath: (path) =>
          path === first
            ? Effect.andThen(Deferred.await(read), fs.realPath(path))
            : fs.realPath(path),
        open: (path, options) =>
          path === second
            ? Effect.tap(fs.open(path, options), () =>
                Effect.addFinalizer(() => Deferred.succeed(read, undefined)),
              )
            : fs.open(path, options),
      }),
    )

    expect(found).toEqual([
      { path: 'web/AGENTS.md', text: 'Web rules' },
      { path: 'api/AGENTS.md', text: 'API rules' },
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

test('interrupting the last reader releases pending filesystem work', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const reading = yield* Deferred.make<void>()
    const abandoned = yield* Deferred.make<void>()

    yield* Effect.gen(function* () {
      const { find } = yield* DirectoryInstructions
      const first = yield* start(find('/work', ['api']))
      const second = yield* start(find('/work', ['api']))

      yield* Deferred.await(reading)

      yield* Fiber.interrupt(first)

      expect(yield* Deferred.isDone(abandoned)).toBe(false)

      yield* Fiber.interrupt(second)

      expect(yield* Deferred.isDone(abandoned)).toBe(true)
    }).pipe(
      Effect.provide(DirectoryInstructions.layer),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        realPath: () =>
          Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(abandoned, undefined)),
          ),
      }),
    )
  }).pipe(Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds'), Effect.runPromise))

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
