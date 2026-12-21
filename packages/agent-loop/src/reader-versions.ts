import { Effect } from 'effect'
import type { SqlClient, SqlConnection } from 'effect/sql'

import { ReaderPriority } from './reader-admission.ts'

export const trackReaderVersions = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  capacity: number,
) {
  const versions = new WeakMap<SqlConnection.Connection, number>()

  const changed = Effect.gen(function* () {
    const reader = yield* sql.reserve
    const [row] = yield* reader.executeValues('PRAGMA main.data_version', [])
    const version = row?.[0]

    if (typeof version !== 'number') {
      return true
    }

    const previous = versions.get(reader)

    versions.set(reader, version)

    return previous !== version
  }).pipe(
    Effect.scoped,
    Effect.provideService(ReaderPriority, 'Maintenance'),
    Effect.orElseSucceed(() => true),
  )

  yield* Effect.replicateEffect(changed, capacity, { concurrency: capacity, discard: true })

  return changed
})
