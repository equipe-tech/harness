import { dirname, join } from 'node:path'

import { Effect, Option } from 'effect'
import type { FileSystem } from 'effect'

export const snapshotStore = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, path: string) {
  const directory = dirname(dirname(path))
  const names = yield* fs.readDirectory(directory)
  const repo = names.find((name) => name.startsWith('.harness-snapshots-'))

  return join(directory, yield* Effect.fromOption(Option.fromNullishOr(repo)))
})
