import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { serverDatabase } from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

export type SavedThreadState = {
  readonly turns: number
  readonly events: number
  readonly compactions: number
  readonly triggers: ReadonlyArray<string>
}

export const emptyThreadState: SavedThreadState = {
  turns: 0,
  events: 0,
  compactions: 0,
  triggers: [],
}

const readThreadState = (database: string, threadId: ThreadId): SavedThreadState => {
  const db = new Database(database, { readonly: true })

  try {
    const counts = db
      .query<{ events: number; compactions: number | null; turns: number | null }, [string]>(
        `SELECT COUNT(*) AS events,
          SUM(json_extract(payload, '$._tag') = 'HistoryCompacted') AS compactions,
          SUM(json_extract(payload, '$._tag') = 'RunEnded') AS turns
        FROM thread_events WHERE thread_id = ?`,
      )
      .get(threadId)

    const triggers = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'thread_events' ORDER BY name",
      )
      .all()

    return {
      turns: counts?.turns ?? 0,
      events: counts?.events ?? 0,
      compactions: counts?.compactions ?? 0,
      triggers: triggers.map(({ name }) => name),
    }
  } finally {
    db.close()
  }
}

export const adoptSnapshot = (
  snapshot: string,
  database: string,
  threadId: ThreadId,
  project: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (yield* fs.exists(`${snapshot}-wal`)) {
      return yield* Effect.die(
        new Error(`${snapshot} has a WAL file. Copy a checkpointed snapshot.`),
      )
    }

    yield* fs.copyFile(snapshot, database)

    const db = new Database(database)

    try {
      const moved = db.run('UPDATE threads SET cwd = ? WHERE id = ?', [project, threadId])

      if (moved.changes !== 1) {
        return yield* Effect.die(new Error(`${snapshot} has no thread ${threadId}`))
      }
    } finally {
      db.close()
    }

    const state = readThreadState(database, threadId)

    if (state.turns === 0) {
      return yield* Effect.die(new Error(`${snapshot} has no finished turn`))
    }

    return state
  })

export const databaseBytes = (database: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const size = (path: string) =>
      fs.stat(path).pipe(
        Effect.map(({ size }) => Number(size)),
        Effect.orElseSucceed(() => 0),
      )

    return { db_bytes: yield* size(database), wal_bytes: yield* size(`${database}-wal`) }
  })

export const saveSnapshot = (database: string, directory: string, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const server = yield* serverDatabase(database)

    if (server === undefined) {
      return yield* Effect.die(new Error('The database workers are not running'))
    }

    const [result] = yield* server.writer.sql.unsafe<{
      busy: number
      log: number
      checkpointed: number
    }>('PRAGMA wal_checkpoint(TRUNCATE)')

    if (result === undefined || result.busy !== 0) {
      return yield* Effect.die(new Error(`WAL checkpoint was busy: ${JSON.stringify(result)}`))
    }

    const target = join(directory, name)

    yield* fs.makeDirectory(directory, { recursive: true })

    yield* fs.copyFile(database, target)

    return target
  })
