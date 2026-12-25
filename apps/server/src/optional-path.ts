import { Effect } from 'effect'
import type { FileSystem } from 'effect'

export const optionalInfo = (fs: FileSystem.FileSystem, path: string) =>
  fs.lstat(path).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === 'NotFound',
      () => Effect.succeed(undefined),
    ),
  )
