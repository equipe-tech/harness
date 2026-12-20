import { Database, SQLiteError } from 'bun:sqlite'
import { dirname } from 'node:path'

import { Clock, Context, Data, Duration, Effect, FileSystem, Layer, Semaphore } from 'effect'

import { makeFileReservations } from './file-reservations.ts'

class SqliteFileLockError extends Data.TaggedError('SqliteFileLockError')<{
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

const begin = (database: Database, statement: string) =>
  Effect.try({
    try: () => {
      if (statement === 'BEGIN EXCLUSIVE') {
        database.run('PRAGMA journal_mode = MEMORY')
      }

      database.run(statement)
    },
    catch: (error) => error,
  }).pipe(
    Effect.as(true),
    Effect.catchIf(isBusy, () => Effect.succeed(false)),
    Effect.mapError(lockFailed),
  )

const makeFileLock = Effect.fnUntraced(function* (
  filename: string,
  wait: Duration.Input,
  statement: 'BEGIN IMMEDIATE' | 'BEGIN EXCLUSIVE',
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

    while (!(yield* begin(target, statement))) {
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
    return Layer.effect(SqliteFileLock, makeFileLock(filename, wait, 'BEGIN IMMEDIATE', prepare))
  }

  static activityLayer(filename: string) {
    return Layer.effect(SqliteFileLock, makeFileLock(filename, '5 seconds', 'BEGIN EXCLUSIVE'))
  }

  static readonly hold = <A, E, R>(
    filename: string,
    mode: 'Immediate' | 'Exclusive',
    task: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | SqliteFileLockError, R | FileSystem.FileSystem> =>
    Effect.flatMap(SqliteFileLock, (lock) => lock.exclusive(() => task)).pipe(
      Effect.provide(
        mode === 'Immediate'
          ? SqliteFileLock.layer(filename, 0)
          : SqliteFileLock.activityLayer(filename),
      ),
    )

  static readonly makeReservations = () => {
    const reservations = makeFileReservations()

    return <A, E, R>(
      filename: string,
      mode: keyof typeof reservations,
      task: Effect.Effect<A, E, R>,
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem

          yield* fs
            .makeDirectory(dirname(filename), { recursive: true, mode: 0o700 })
            .pipe(Effect.mapError(lockFailed))

          const release = yield* Effect.try(() => reservations[mode](filename)).pipe(
            Effect.orElseSucceed(() => undefined),
          )

          if (!release) {
            return yield* restore(SqliteFileLock.hold(filename, mode, task))
          }

          const exit = yield* Effect.exit(restore(task))

          yield* Effect.try({ try: release, catch: lockFailed })

          return yield* exit
        }),
      )
  }

  static isActive(filename: string) {
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      if (!(yield* fs.exists(filename).pipe(Effect.mapError(lockFailed)))) {
        return false
      }

      return yield* Effect.try({
        try: () => {
          using database = new Database(filename, { readonly: true })

          database.run('PRAGMA busy_timeout = 0')

          database.query('SELECT 1 FROM sqlite_schema LIMIT 1').get()

          return false
        },
        catch: (error) => error,
      }).pipe(
        Effect.catchIf(isBusy, () => Effect.succeed(true)),
        Effect.mapError(lockFailed),
      )
    })
  }
}
