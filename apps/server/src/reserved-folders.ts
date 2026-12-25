import { basename, dirname, join, resolve, sep } from 'node:path'

import { Effect } from 'effect'
import type { FileSystem } from 'effect'

const reservedFolders = ['.harness', '.agents']

const linkLimit = 40

const canonicalPath = (
  fs: FileSystem.FileSystem,
  path: string,
  links = linkLimit,
): Effect.Effect<string> => {
  const parent = dirname(path)

  const missing =
    parent === path
      ? Effect.succeed(path)
      : Effect.map(canonicalPath(fs, parent, links), (real) => join(real, basename(path)))

  return fs.realPath(path).pipe(
    Effect.catch(() =>
      links === 0
        ? missing
        : fs.readLink(path).pipe(
            Effect.flatMap((link) => canonicalPath(fs, resolve(parent, link), links - 1)),
            Effect.catch(() => missing),
          ),
    ),
  )
}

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
