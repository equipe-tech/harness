import type { Database } from 'bun:sqlite'

import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { Effect } from 'effect'

import { ServiceError } from './service-manager.ts'

const lockFailed = () =>
  new ServiceError({
    message: 'Could not lock the service. Check for another change and try again.',
  })

const prepare = (db: Database) => {
  db.run(
    'CREATE TABLE IF NOT EXISTS service_change (id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL)',
  )
}

export const serviceChange = (database: string) => {
  const token = crypto.randomUUID()

  const locked = <A, E, R>(task: (db: Database) => Effect.Effect<A, E, R>) =>
    Effect.flatMap(SqliteFileLock, (lock) => lock.exclusive(task)).pipe(
      Effect.provide(SqliteFileLock.layer(`${database}.service-lock`, 0, prepare)),
      Effect.catchTag('SqliteFileLockError', () => Effect.fail(lockFailed())),
    )

  const change = <A, E, R>(
    mutate: (mark: Effect.Effect<void, ServiceError>) => Effect.Effect<A, E, R>,
  ) =>
    locked((db) =>
      mutate(
        Effect.try({
          try: () => {
            db.run('INSERT OR REPLACE INTO service_change (id, token) VALUES (1, ?)', [token])
          },
          catch: lockFailed,
        }),
      ),
    )

  const confirm = locked((db) =>
    Effect.try({
      try: () => db.query('SELECT 1 FROM service_change WHERE token = ?').get(token),
      catch: lockFailed,
    }).pipe(
      Effect.flatMap((current) =>
        current
          ? Effect.void
          : Effect.fail(
              new ServiceError({ message: 'The service changed. Reopen Harness and try again.' }),
            ),
      ),
    ),
  )

  return { change, confirm }
}
