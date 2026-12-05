import { Database, SQLiteError } from 'bun:sqlite'
import { dirname } from 'node:path'

import { Clock, Context, Data, Duration, Effect, FileSystem, Layer, Semaphore } from 'effect'

export class SqliteFileLockError extends Data.TaggedError('SqliteFileLockError')<{
  readonly reason: 'Timeout' | 'Failed'
}> {}

interface SqliteFileLockService {
  readonly exclusive: <A, E, R>(
    use: (database: Database) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqliteFileLockError, R>
}

const pollInterval = Duration.millis(25)

const lockFailed = () => new SqliteFileLockError({ reason: 'Failed' })

const isBusy = (error: unknown) => error instanceof SQLiteError && error.code === 'SQLITE_BUSY'

const openDatabase = (filename: string) =>
  Effect.try({
    try: () => {
      const database = new Database(filename, { create: true })

      database.run('PRAGMA busy_timeout = 0')

      return database
    },
    catch: lockFailed,
  })

const begin = (database: Database) =>
  Effect.try({
    try: () => database.run('BEGIN IMMEDIATE'),
    catch: (error) => error,
  }).pipe(
    Effect.as(true),
    Effect.catchIf(isBusy, () => Effect.succeed(false)),
    Effect.mapError(lockFailed),
  )

const makeFileLock = Effect.fnUntraced(function* (
  filename: string,
  wait: Duration.Input,
  prepare?: (database: Database) => void,
) {
  const fs = yield* FileSystem.FileSystem
  const permits = yield* Semaphore.make(1)
  const timeout = Duration.toMillis(wait)
  let opened: Database | undefined

  yield* Effect.addFinalizer(() => Effect.sync(() => opened?.close()))

  const directory = fs
    .makeDirectory(dirname(filename), { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(lockFailed))

  const database = Effect.suspend(() =>
    opened === undefined
      ? directory.pipe(
          Effect.andThen(openDatabase(filename)),
          Effect.tap((value) =>
            Effect.sync(() => {
              opened = value
            }),
          ),
        )
      : Effect.succeed(opened),
  )

  const rollback = (target: Database) =>
    Effect.try({ try: () => target.run('ROLLBACK'), catch: lockFailed }).pipe(
      Effect.catch(() =>
        Effect.sync(() => {
          target.close(false)

          opened = undefined
        }),
      ),
      Effect.asVoid,
    )

  const release = (target: Database) =>
    Effect.try({ try: () => target.run('COMMIT'), catch: lockFailed }).pipe(
      Effect.tapError(() => rollback(target)),
      Effect.asVoid,
    )

  const acquire = Effect.fnUntraced(function* (
    target: Database,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) {
    const deadline = (yield* Clock.currentTimeMillis) + timeout

    while (!(yield* begin(target))) {
      if ((yield* Clock.currentTimeMillis) >= deadline) {
        return yield* new SqliteFileLockError({ reason: 'Timeout' })
      }

      yield* restore(Effect.sleep(pollInterval))
    }

    if (prepare !== undefined) {
      yield* Effect.try({ try: () => prepare(target), catch: lockFailed }).pipe(
        Effect.tapError(() => rollback(target)),
      )
    }
  })

  return SqliteFileLock.of({
    exclusive: (use) =>
      permits.withPermit(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const target = yield* database

            yield* acquire(target, restore)

            const exit = yield* Effect.exit(restore(Effect.suspend(() => use(target))))

            yield* release(target)

            return yield* exit
          }),
        ),
      ),
  })
})

export class SqliteFileLock extends Context.Service<SqliteFileLock, SqliteFileLockService>()(
  '@harness/sqlite-file-lock/SqliteFileLock',
) {
  static layer(filename: string, wait: Duration.Input, prepare?: (database: Database) => void) {
    return Layer.effect(SqliteFileLock, makeFileLock(filename, wait, prepare))
  }
}
