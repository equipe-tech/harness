import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { serverDatabase } from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

export type SavedThreadState = {
  readonly threads: number
  readonly turns: number
  readonly events: number
  readonly compactions: number
}

export const emptyThreadState: SavedThreadState = {
  threads: 0,
  turns: 0,
  events: 0,
  compactions: 0,
}

type Target = { readonly id: ThreadId; readonly cwd: string }

const readThreadStates = (db: Database) =>
  db
    .query<Omit<SavedThreadState, 'threads'>, []>(
      `SELECT COUNT(e.sequence) AS events,
        COALESCE(SUM(json_extract(e.payload, '$._tag') = 'HistoryCompacted'), 0) AS compactions,
        COALESCE(SUM(json_extract(e.payload, '$._tag') = 'RunEnded'), 0) AS turns
      FROM threads AS t LEFT JOIN thread_events AS e ON e.thread_id = t.id
      GROUP BY t.id`,
    )
    .all()

export const eventTriggers = (database: string) => {
  using db = new Database(database, { readonly: true })

  return db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'thread_events' ORDER BY name",
    )
    .all()
    .map(({ name }) => name)
}

export const adoptSnapshot = (snapshot: string, database: string, targets: ReadonlyArray<Target>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (yield* fs.exists(`${snapshot}-wal`)) {
      return yield* Effect.fail(
        new Error(`${snapshot} has a WAL file. Copy a checkpointed snapshot.`),
      )
    }

    yield* fs.copyFile(snapshot, database)

    using db = new Database(database)

    const states = readThreadStates(db)
    const [first] = states
    const threads = states.length

    if (targets.length === 0 || (threads !== 1 && threads !== targets.length)) {
      return yield* Effect.fail(
        new Error(`${snapshot} has ${threads} threads, expected ${targets.length} threads`),
      )
    }

    if (
      states.some(
        (state) =>
          state.turns !== first?.turns ||
          state.events !== first?.events ||
          state.compactions !== first?.compactions,
      )
    ) {
      return yield* Effect.fail(new Error(`${snapshot} has inconsistent thread histories`))
    }

    if (!first?.turns) {
      return yield* Effect.fail(new Error(`${snapshot} has no finished turn`))
    }

    const move = db.query('UPDATE threads SET cwd = ? WHERE id = ?')

    const relocate = db.transaction(() => {
      for (const { id, cwd } of targets.slice(0, threads)) {
        if (move.run(cwd, id).changes !== 1) {
          return id
        }
      }

      return undefined
    })

    const missing = relocate()

    if (missing !== undefined) {
      return yield* Effect.fail(new Error(`${snapshot} has no thread ${missing}`))
    }

    return { threads, ...first }
  })

export const databaseBytes = (database: string) => ({
  db_bytes: Bun.file(database).size,
  wal_bytes: Bun.file(`${database}-wal`).size,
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
