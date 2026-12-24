import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'

import { DirectoryInstructions } from './directory-instructions.ts'

const start = Effect.forkChild({ startImmediately: true })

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

const holdProbes = (paths: ReadonlyArray<string>, roots: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    const dir = join(root, 'src')
    const ready = Deferred.makeUnsafe<void>()
    const calls: Array<string> = []
    const release = Deferred.makeUnsafe<void>()

    yield* fs.makeDirectory(dir)

    yield* fs.writeFileString(join(dir, 'main.ts'), '')

    yield* fs.writeFileString(join(dir, 'AGENTS.md'), 'Read this')

    const blocked = <A, E>(label: string, task: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        calls.push(label)

        if (calls.filter((value) => value === 'root').length === roots) {
          yield* Deferred.succeed(ready, undefined)
        }

        yield* Deferred.await(release)

        return yield* task
      })

    return yield* Effect.gen(function* () {
      const { find } = yield* DirectoryInstructions

      const reads = yield* start(
        Effect.forEach(paths, (path) => find(root, [path]), { concurrency: paths.length }),
      )

      yield* Deferred.await(ready)

      yield* Effect.yieldNow

      const initial = calls.slice().sort()

      yield* Deferred.succeed(release, undefined)

      const results = yield* Fiber.join(reads)

      return { initial, results, calls: calls.sort() }
    }).pipe(
      Effect.provide(DirectoryInstructions.layer),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        realPath: (path) =>
          blocked(
            path === root ? 'root' : path.endsWith('AGENTS.md') ? 'instruction' : 'target',
            fs.realPath(path),
          ),
        stat: (path) => blocked('stat', fs.stat(path)),
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

test('a single touched file overlaps root, target and metadata without opening unverified instructions', async () => {
  const { initial, calls, results } = await holdProbes(['src/main.ts', 'src/main.ts'], 1)

  expect(initial).toEqual(['root', 'stat', 'target'])
  expect(calls).toEqual(['instruction', 'root', 'stat', 'target'])

  expect(results).toEqual([
    [{ path: 'src/AGENTS.md', text: 'Read this' }],
    [{ path: 'src/AGENTS.md', text: 'Read this' }],
  ])
})

test('two blocked lookups leave no budget to speculate on a third single file', async () => {
  const { initial } = await holdProbes(['first', 'second', 'third'], 3)

  expect(initial).toEqual(['root', 'root', 'root', 'stat', 'stat', 'target', 'target'])
})

test('a symlinked root resolves parent traversals physically and missing files use the nearest real parent', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { find } = yield* DirectoryInstructions
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    const actual = join(root, 'nested', 'work')
    const src = join(actual, 'src')
    const alias = join(root, 'alias')
    const wrong = join(root, 'work', 'src')

    yield* fs.makeDirectory(src, { recursive: true })

    yield* fs.makeDirectory(wrong, { recursive: true })

    yield* fs.symlink(actual, alias)

    yield* fs.symlink(wrong, join(actual, 'outside'))

    yield* fs.writeFileString(join(src, 'AGENTS.md'), 'Inside')

    yield* fs.writeFileString(join(src, 'file'), '')

    yield* fs.writeFileString(join(wrong, 'AGENTS.md'), 'Outside')

    yield* fs.writeFileString(join(wrong, 'file'), '')

    expect(yield* find(alias, ['../work/src/file'])).toEqual([
      { path: 'src/AGENTS.md', text: 'Inside' },
    ])

    expect(yield* find(actual, ['outside/file'])).toEqual([])

    expect(yield* find(actual, ['src/deleted/file'])).toEqual([
      { path: 'src/AGENTS.md', text: 'Inside' },
    ])

    expect(yield* find(alias, ['src/deleted/file'])).toEqual([
      { path: 'src/AGENTS.md', text: 'Inside' },
    ])
  }).pipe(
    Effect.provide(DirectoryInstructions.layer),
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.runPromise,
  ))
