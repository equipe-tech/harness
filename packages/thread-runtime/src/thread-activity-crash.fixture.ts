import { BunFileSystem, BunRuntime } from '@effect/platform-bun'
import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { Effect } from 'effect'

const filename = Bun.argv[2]

if (filename === undefined) {
  throw new Error('Expected an activity file')
}

BunRuntime.runMain(
  Effect.flatMap(SqliteFileLock, (lock) =>
    lock.exclusive((database) =>
      Effect.sync(() => {
        database.exec('PRAGMA cache_size = 1; UPDATE saved SET value = randomblob(65536);')
      }).pipe(
        Effect.andThen(Effect.promise(() => Bun.write(Bun.stdout, 'ready\n'))),
        Effect.andThen(Effect.never),
      ),
    ),
  ).pipe(
    Effect.provide(SqliteFileLock.activityLayer(filename)),
    Effect.provide(BunFileSystem.layer),
  ),
)
