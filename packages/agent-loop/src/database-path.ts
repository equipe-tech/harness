import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { Effect, FileSystem } from 'effect'

export const canonicalDatabase = (
  filename: string,
): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const parent = dirname(filename)

    return yield* fs.realPath(filename).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === 'NotFound' && parent !== filename,
        () =>
          Effect.gen(function* () {
            const directory = yield* canonicalDatabase(parent)

            return yield* fs.readLink(filename).pipe(
              Effect.flatMap((target) =>
                canonicalDatabase(isAbsolute(target) ? target : `${directory}${sep}${target}`),
              ),
              Effect.orElseSucceed(() => join(directory, basename(filename))),
            )
          }),
      ),
      Effect.orElseSucceed(() => resolve(filename)),
    )
  })
