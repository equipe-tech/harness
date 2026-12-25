import { serverDatabase, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { makeIdleThreads } from './idle-threads.ts'
import type { MeterSources } from './workspace-meters.ts'

export const workspaceDatabase = Effect.fnUntraced(function* (
  filename: string,
  sources: MeterSources,
  running: ReadonlySet<ThreadId>,
) {
  const database = yield* serverDatabase(filename)

  const sqlite = database
    ? Layer.succeed(SqlClient.SqlClient, database.reader)
    : threadDatabaseReader(filename)

  const watch = database
    ? yield* makeIdleThreads(running, database.trackVersions, sources)
    : undefined

  return { database, sqlite, watch }
})
