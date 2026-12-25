import { basename, dirname, isAbsolute, join, sep } from 'node:path'

import { Effect } from 'effect'
import type { FileSystem } from 'effect'

const reservedFolders = ['.harness', '.agents']

const linkLimit = 40

const canonicalPath = (fs: FileSystem.FileSystem, start: string) => {
  let links = 0

  const resolved = (path: string): Effect.Effect<string> =>
    fs.realPath(path).pipe(Effect.catch(() => resolvedByParts(path)))

  const resolvedByParts = (path: string) =>
    Effect.gen(function* () {
      const parent = dirname(path)

      if (parent === path) {
        return path
      }

      const folder = yield* resolved(parent)
      const entry = join(folder, basename(path))

      const link =
        links < linkLimit ? yield* fs.readLink(entry).pipe(Effect.orElseSucceed(() => null)) : null

      if (link === null) {
        return entry
      }

      links += 1

      let target = isAbsolute(link) ? sep : folder

      for (const part of link.split(sep)) {
        target = part === '..' ? dirname(target) : yield* resolved(join(target, part))
      }

      return target
    })

  return resolved(start)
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
