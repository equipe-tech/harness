import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { residentDatabaseWorkers, serverDatabase } from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import type { WorkerResponse } from '../../../packages/agent-loop/src/database-protocol.ts'
import { WriterOperation } from '../../../packages/agent-loop/src/database-statements.ts'

export const makeAppendCounter = () => {
  let events = 0
  let commits = 0
  let tailChecks = 0
  let payloadRows = 0
  let readerTrips = 0
  let statements = 0

  const history = (rows: ReadonlyArray<object>) => {
    const [head] = rows

    if (
      head &&
      'payload' in head &&
      head.payload === null &&
      'revision' in head &&
      'schema' in head &&
      'sequence' in head
    ) {
      tailChecks++

      payloadRows += rows.length - 1
    }
  }

  const reader = (reply: WorkerResponse) => {
    if (reply._tag === 'Query') {
      readerTrips++

      statements++

      history(reply.value)
    } else if (reply._tag === 'Lookups') {
      readerTrips++

      statements += reply.value.length

      for (const result of reply.value) {
        if (result._tag === 'Rows') {
          history(result.value)
        }
      }
    }
  }

  const measureReads = () => {
    const checks = tailChecks
    const rows = payloadRows
    const trips = readerTrips
    const queries = statements

    return () => ({
      reader_query_round_trips: readerTrips - trips,
      reader_query_statements: statements - queries,
      history_tail_checks: tailChecks - checks,
      history_tail_payload_rows: payloadRows - rows,
    })
  }

  const observe = (reply: WorkerResponse) => {
    if (reply._tag !== 'Append') {
      return
    }

    const before = events

    for (const member of reply.value) {
      if (member._tag === 'Committed') {
        events += member.receipts.length
      }
    }

    if (events > before) {
      commits++
    }
  }

  const begin = () => {
    const initialEvents = events
    const initialCommits = commits

    return (observed: number) => {
      const committed = events - initialEvents

      if (committed !== observed || committed === 0) {
        throw new Error(`Append receipts cover ${committed} events, observed ${observed}`)
      }

      return commits - initialCommits
    }
  }

  return { observe, begin, reader, measureReads }
}

export type AppendCounter = ReturnType<typeof makeAppendCounter>

export const agentLoopWorkers = (
  database: string,
  counter: AppendCounter,
  workers = residentDatabaseWorkers,
) =>
  workers(database, (url, readonly) => {
    const worker = new Worker(url)

    const observe = readonly ? counter.reader : counter.observe

    worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => observe(event.data))

    return worker
  })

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
    .query<Omit<SavedThreadState, 'threads'> & { successfulTurns: number }, []>(
      `SELECT COUNT(e.sequence) AS events,
        COALESCE(SUM(json_extract(e.payload, '$._tag') = 'HistoryCompacted'), 0) AS compactions,
        COUNT(*) FILTER (WHERE json_extract(e.payload, '$._tag') = 'RunEnded') AS turns,
        COUNT(*) FILTER (WHERE json_extract(e.payload, '$._tag') = 'RunEnded'
          AND json_type(e.payload, '$.failure') IS NULL) AS successfulTurns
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

const compatibleThreadCount = (threads: number, targets: number) =>
  targets > 0 && (threads === 1 || threads === targets)

export const adoptSnapshot = (
  snapshot: string,
  database: string,
  targets: ReadonlyArray<Target>,
  coldResume: boolean,
) =>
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

    if (!compatibleThreadCount(threads, targets.length)) {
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

    if (coldResume && first.successfulTurns < 3000) {
      return yield* Effect.fail(
        new Error(
          `--cold-resume requires at least 3000 successful turns, got ${first.successfulTurns}`,
        ),
      )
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

    return { threads, turns: first.turns, events: first.events, compactions: first.compactions }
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

    const [result] = yield* server.writer.sql
      .unsafe<{
        busy: number
        log: number
        checkpointed: number
      }>('PRAGMA wal_checkpoint(TRUNCATE)')
      .pipe(Effect.provideService(WriterOperation, 'Checkpoint'))

    if (result === undefined || result.busy !== 0) {
      return yield* Effect.die(new Error(`WAL checkpoint was busy: ${JSON.stringify(result)}`))
    }

    const target = join(directory, name)

    yield* fs.makeDirectory(directory, { recursive: true })

    yield* fs.copyFile(database, target)

    return target
  })
