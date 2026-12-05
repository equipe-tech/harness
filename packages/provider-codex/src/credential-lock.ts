import type { Database } from 'bun:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { Context, Duration, Effect, Layer, Semaphore } from 'effect'

import { StoreUnavailable } from './credential-store.ts'

interface SignOutCounter {
  readonly read: Effect.Effect<number, StoreUnavailable>
  readonly increment: Effect.Effect<void, StoreUnavailable>
}

interface CredentialLockService {
  readonly exclusive: <A, E, R>(
    use: (signOuts: SignOutCounter) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | StoreUnavailable, R>
}

const defaultWait = Duration.minutes(1)

const lockFailed = () => new StoreUnavailable({ reason: 'LockFailed' })

const prepare = (database: Database) => {
  database.run(
    'CREATE TABLE IF NOT EXISTS sign_outs (id INTEGER PRIMARY KEY CHECK (id = 1), count INTEGER NOT NULL)',
  )
}

const counter = (database: Database): SignOutCounter => ({
  read: Effect.try({
    try: () =>
      database.query<{ count: number }, []>('SELECT count FROM sign_outs WHERE id = 1').get()
        ?.count ?? 0,
    catch: lockFailed,
  }),
  increment: Effect.try({
    try: () =>
      database.run(
        'INSERT INTO sign_outs (id, count) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET count = count + 1',
      ),
    catch: lockFailed,
  }).pipe(Effect.asVoid),
})

const makeFileLock = Effect.gen(function* () {
  const lock = yield* SqliteFileLock

  return CredentialLock.of({
    exclusive: (use) =>
      lock
        .exclusive((database) => Effect.result(use(counter(database))))
        .pipe(
          Effect.mapError(
            ({ reason }) =>
              new StoreUnavailable({ reason: reason === 'Timeout' ? 'LockTimeout' : 'LockFailed' }),
          ),
          Effect.flatMap(Effect.fromResult),
        ),
  })
})

const makeMemoryLock = Effect.gen(function* () {
  const permits = yield* Semaphore.make(1)
  let count = 0

  const signOuts: SignOutCounter = {
    read: Effect.sync(() => count),
    increment: Effect.sync(() => {
      count += 1
    }),
  }

  return CredentialLock.of({
    exclusive: (use) => permits.withPermit(Effect.suspend(() => use(signOuts))),
  })
})

export class CredentialLock extends Context.Service<CredentialLock, CredentialLockService>()(
  '@harness/provider-codex/CredentialLock',
) {
  static layerFile(filename: string, wait: Duration.Input = defaultWait) {
    return Layer.effect(CredentialLock, makeFileLock).pipe(
      Layer.provide(SqliteFileLock.layer(filename, wait, prepare)),
    )
  }

  static readonly layerBun = CredentialLock.layerFile(
    join(homedir(), '.harness', 'chatgpt.lock'),
  ).pipe(Layer.provide(BunFileSystem.layer))

  static readonly layerMemory = Layer.effect(CredentialLock, makeMemoryLock)
}
