import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Layer } from 'effect'

import { localProjectFolders, ProjectFolders } from './project-folders.ts'

test('skips vanished and replaced folders and fills their places with later matches', async () => {
  const stable = Array.from({ length: 99 }, (_, index) => `project-${100 + index}`)

  const names = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-folders-' })
    const root = join(home, 'projects')

    yield* fs.makeDirectory(root)

    for (const name of ['deleted', 'file', ...stable, 'remaining', 'truncated']) {
      yield* fs.makeDirectory(join(root, name))
    }

    const files = Layer.succeed(FileSystem.FileSystem, {
      ...fs,
      readDirectoryEntries: (path) =>
        Effect.gen(function* () {
          const entries = yield* fs.readDirectoryEntries(path)

          yield* fs.remove(join(root, 'deleted'))

          yield* fs.remove(join(root, 'file'))

          yield* fs.writeFileString(join(root, 'file'), 'not a directory')

          return entries
        }),
    })

    const folders = localProjectFolders([], Effect.succeed([]), home).pipe(
      Layer.provide([threadCatalogLayer(join(home, 'threads.sqlite')), files]),
    )

    const rows = yield* ProjectFolders.use((service) => service.browse('~/projects/')).pipe(
      Effect.provide(folders),
    )

    return rows.map(({ name }) => name)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(names).toEqual([...stable, 'remaining'])
})

test('keeps the default folder across restarts and rejects a path that is not a folder', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-folders-' })
    const filename = join(directory, 'threads.sqlite')
    const chosen = join(directory, 'projects')
    const file = join(directory, 'notes.txt')

    yield* fs.makeDirectory(chosen)

    yield* fs.writeFileString(file, 'notes')

    const folders = () =>
      localProjectFolders([]).pipe(Layer.provide([threadCatalogLayer(filename), BunServices.layer]))

    const saved = yield* ProjectFolders.use((service) => service.setDefaultFolder(chosen)).pipe(
      Effect.provide(folders()),
    )

    const rejected = yield* ProjectFolders.use((service) => service.setDefaultFolder(file)).pipe(
      Effect.flip,
      Effect.provide(folders()),
    )

    const reopened = yield* ProjectFolders.use((service) => service.defaults).pipe(
      Effect.provide(folders()),
    )

    return { saved, rejected: rejected.reason, reopened, real: yield* fs.realPath(chosen) }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(result.saved.folder).toBe(result.real)
  expect(result.rejected).toBe('InvalidInput')
  expect(result.reopened.folder).toBe(result.real)
})

test('falls back from a removed default folder to ~/Workspaces and then to the home folder', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-folders-' })
    const home = yield* fs.realPath(scratch)
    const chosen = join(home, 'projects')
    const workspaces = join(home, 'Workspaces')

    yield* fs.makeDirectory(chosen)

    yield* fs.makeDirectory(workspaces)

    const folders = localProjectFolders([], Effect.succeed([]), home).pipe(
      Layer.provide([threadCatalogLayer(join(home, 'threads.sqlite')), BunServices.layer]),
    )

    return yield* ProjectFolders.use((service) =>
      Effect.gen(function* () {
        const saved = yield* service.setDefaultFolder(chosen)

        yield* fs.remove(chosen)

        const withWorkspaces = yield* service.defaults

        yield* fs.remove(workspaces)

        const withoutWorkspaces = yield* service.defaults

        return [saved.folder, withWorkspaces.folder, withoutWorkspaces.folder]
      }),
    ).pipe(Effect.provide(folders))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(result).toEqual(['~/projects', '~/Workspaces', '~'])
})
