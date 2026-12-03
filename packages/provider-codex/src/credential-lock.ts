import { Database, SQLiteError } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { Clock, Context, Duration, Effect, Layer, Semaphore } from 'effect'

import { StoreUnavailable } from './credential-store.ts'

interface CredentialLockService {
  readonly exclusive: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | StoreUnavailable, R>
  readonly signOuts: Effect.Effect<number, StoreUnavailable>
  readonly recordSignOut: Effect.Effect<void, StoreUnavailable>
}

const pollInterval = Duration.millis(25)
const defaultWait = Duration.minutes(1)

const lockFailed = () => new StoreUnavailable({ reason: 'LockFailed' })

const isBusy = (error: unknown) => error instanceof SQLiteError && error.code === 'SQLITE_BUSY'

const openDatabase = (filename: string) =>
  Effect.try({
    try: () => {
      mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })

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

const prepare = (database: Database) =>
  Effect.try({
    try: () =>
      database.run(
        'CREATE TABLE IF NOT EXISTS sign_outs (id INTEGER PRIMARY KEY CHECK (id = 1), count INTEGER NOT NULL)',
      ),
    catch: lockFailed,
  })

const makeFileLock = Effect.fnUntraced(function* (filename: string, wait: Duration.Input) {
  const permits = yield* Semaphore.make(1)
  const timeout = Duration.toMillis(wait)
  let opened: Database | undefined

  yield* Effect.addFinalizer(() => Effect.sync(() => opened?.close()))

  const database = Effect.suspend(() =>
    opened === undefined
      ? openDatabase(filename).pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              opened = value
            }),
          ),
        )
      : Effect.succeed(opened),
  )

  const use = <A>(run: (target: Database) => A) =>
    Effect.flatMap(database, (target) => Effect.try({ try: () => run(target), catch: lockFailed }))

  const acquire = Effect.fnUntraced(function* (
    target: Database,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) {
    const deadline = (yield* Clock.currentTimeMillis) + timeout

    while (!(yield* begin(target))) {
      if ((yield* Clock.currentTimeMillis) >= deadline) {
        return yield* new StoreUnavailable({ reason: 'LockTimeout' })
      }

      yield* restore(Effect.sleep(pollInterval))
    }

    yield* prepare(target).pipe(Effect.tapError(() => Effect.sync(() => target.run('ROLLBACK'))))
  })

  return CredentialLock.of({
    exclusive: (effect) =>
      permits.withPermit(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const target = yield* database

            yield* acquire(target, restore)

            return yield* restore(effect).pipe(
              Effect.ensuring(Effect.sync(() => target.run('COMMIT'))),
            )
          }),
        ),
      ),
    signOuts: use(
      (target) =>
        target.query<{ count: number }, []>('SELECT count FROM sign_outs WHERE id = 1').get()
          ?.count ?? 0,
    ),
    recordSignOut: use((target) =>
      target.run(
        'INSERT INTO sign_outs (id, count) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET count = count + 1',
      ),
    ).pipe(Effect.asVoid),
  })
})

const makeMemoryLock = Effect.gen(function* () {
  const permits = yield* Semaphore.make(1)
  let signOuts = 0

  return CredentialLock.of({
    exclusive: (effect) => permits.withPermit(effect),
    signOuts: Effect.sync(() => signOuts),
    recordSignOut: Effect.sync(() => {
      signOuts += 1
    }),
  })
})

export class CredentialLock extends Context.Service<CredentialLock, CredentialLockService>()(
  '@harness/provider-codex/CredentialLock',
) {
  static layerFile(filename: string, wait: Duration.Input = defaultWait) {
    return Layer.effect(CredentialLock, makeFileLock(filename, wait))
  }

  static readonly layerBun = CredentialLock.layerFile(join(homedir(), '.harness', 'chatgpt.lock'))

  static readonly layerMemory = Layer.effect(CredentialLock, makeMemoryLock)
}
