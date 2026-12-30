import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { nextRoomDelivery } from './room-deliveries.ts'
import { turnOnRoom } from './room-posts.ts'
import { threadDatabaseWriter } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'
import { workspaceCatalogTables } from './workspace-catalog.fixture.ts'

export const roomTarget = { project: '/project', group: 'group' }

export const unread = (sql: SqlClient.SqlClient) =>
  sql`
    SELECT thread_id, sequence, mentioned FROM room_unread ORDER BY thread_id, sequence
  `.values

export const head = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, thread: ThreadId) {
  const row = yield* nextRoomDelivery(sql, thread)

  return row ?? (yield* Effect.die('Missing delivery'))
})

export const roomScenario = <E>(
  body: (sql: SqlClient.SqlClient, store: ThreadStore['Service']) => Effect.Effect<void, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'rooms.sqlite')
    using db = new Database(filename)

    db.exec(`
      ${workspaceCatalogTables}
      CREATE TABLE workspace_settings (name TEXT PRIMARY KEY, value TEXT);
      INSERT INTO threads (id, cwd, thread_group) VALUES
        ('a', '/project', '{"id":"group"}'), ('b', '/project', '{"id":"group"}'), ('c', '/project', '{"id":"group"}');
    `)

    yield* TestClock.setTime(100)

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      yield* turnOnRoom(sql, roomTarget)

      yield* body(sql, yield* ThreadStore)
    }).pipe(Effect.provide([ThreadStore.sqlite(filename), threadDatabaseWriter(filename)]))
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
