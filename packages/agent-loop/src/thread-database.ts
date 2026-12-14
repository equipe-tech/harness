import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { Effect, FileSystem, Layer, LayerMap } from 'effect'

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

class ThreadDatabaseWriters extends LayerMap.Service<ThreadDatabaseWriters>()(
  '@harness/agent-loop/ThreadDatabaseWriters',
  { lookup: (filename: string) => SqliteClient.layer({ filename }) },
) {}

const processMemo = Layer.makeMemoMapUnsafe()

const processWriters = Layer.fromBuild((_, scope) =>
  Layer.buildWithMemoMap(ThreadDatabaseWriters.layer, processMemo, scope),
)

export const threadDatabaseWriter = (filename: string) =>
  filename === ':memory:' || filename === '' || filename.startsWith('file:')
    ? SqliteClient.layer({ filename })
    : Layer.unwrap(canonicalDatabase(filename).pipe(Effect.map(ThreadDatabaseWriters.get))).pipe(
        Layer.provide([processWriters, BunFileSystem.layer]),
      )
