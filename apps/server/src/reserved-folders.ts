import { basename, dirname, join, sep } from 'node:path'

import { Effect } from 'effect'
import type { FileSystem } from 'effect'

const reservedFolders = ['.harness', '.agents']

const canonicalPath = (fs: FileSystem.FileSystem, path: string): Effect.Effect<string> =>
  fs.realPath(path).pipe(
    Effect.catch(() => {
      const parent = dirname(path)

      return parent === path
        ? Effect.succeed(path)
        : Effect.map(canonicalPath(fs, parent), (real) => join(real, basename(path)))
    }),
  )

export const insideReservedFolder = (fs: FileSystem.FileSystem, home: string, target: string) =>
  Effect.gen(function* () {
    const destination = yield* canonicalPath(fs, target)

    const reserved = yield* Effect.forEach(reservedFolders, (folder) =>
      canonicalPath(fs, join(home, folder)),
    )

    return reserved.some(
      (folder) => destination === folder || destination.startsWith(`${folder}${sep}`),
    )
  })
