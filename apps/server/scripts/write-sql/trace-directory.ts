import { tmpdir } from 'node:os'
import { dirname } from 'node:path'

import { Effect, FileSystem, Option } from 'effect'

const trusted = (info: FileSystem.File.Info, user: number) => {
  const owner = Option.getOrUndefined(info.uid)
  const writable = (info.mode & 0o022) !== 0
  const sticky = (info.mode & 0o1000) !== 0

  return info.type === 'Directory' && (owner === user || owner === 0) && (!writable || sticky)
}

export const traceDirectory = Effect.fnUntraced(function* (directory: string, prefix: string) {
  const fs = yield* FileSystem.FileSystem
  const user = process.getuid?.()
  const volume = yield* fs.realPath(directory || tmpdir())
  const ancestors: Array<string> = []

  for (let path = volume; path !== dirname(path); path = dirname(path)) {
    ancestors.unshift(path)
  }

  for (const path of ancestors) {
    if (user === undefined || !trusted(yield* fs.lstat(path), user)) {
      throw new Error(`Untrusted trace directory: ${path}`)
    }
  }

  return yield* fs.makeTempDirectoryScoped({ directory: volume, prefix })
})
