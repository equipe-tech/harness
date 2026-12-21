import { serverDatabase, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { threadRunIsLive } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { executionActivity } from './execution-count.ts'
import { makeIdleThreads } from './idle-threads.ts'
import type { MeterSources } from './workspace-meters.ts'

export const workspaceDatabase = Effect.fnUntraced(function* (
  filename: string,
  sources: MeterSources,
  probeActivity: typeof threadRunIsLive,
) {
  const database = yield* serverDatabase(filename)
  const activity = database && executionActivity(database)

  const sqlite = database
    ? Layer.succeed(SqlClient.SqlClient, database.reader)
    : threadDatabaseReader(filename)

  const watch =
    database && probeActivity === threadRunIsLive
      ? yield* makeIdleThreads(filename, database.trackVersions, sources, activity?.running)
      : undefined

  return { database, activity, sqlite, watch }
})
