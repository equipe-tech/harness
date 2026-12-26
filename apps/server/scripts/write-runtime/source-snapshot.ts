import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { fingerprint } from './instrument.ts'

type Snapshot = {
  readonly commit: string
  readonly changed: ReadonlyArray<string>
  readonly digest: string
}

export const sourceDigest = Effect.fnUntraced(function* (
  directory: string,
  paths: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem

  const entries = yield* Effect.forEach(
    paths,
    (path) =>
      fs.readFile(join(directory, path)).pipe(Effect.map((bytes) => [path, fingerprint(bytes)])),
    { concurrency: 16 },
  )

  return fingerprint(JSON.stringify(entries))
})

export const verifiedSource = (before: Snapshot, copied: string, after: Snapshot) => {
  if (before.digest !== copied || !Bun.deepEquals(before, after)) {
    throw new Error('Workspace changed during staging. Discard the copy and try again.')
  }

  return { commit: before.commit, changed: before.changed, sourceDigest: copied }
}
