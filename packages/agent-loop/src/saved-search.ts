import { normalize } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { signalBits } from './evidence-signals.ts'
import { authorizeIndex, sharedEvents } from './log-access.ts'
import type { LogAccess } from './log-access.ts'
import { isOutputPreview, loadRetainedOutputs } from './retained-output.ts'
import { expandedLog, readLogPositions, readSavedLog, visibleLog } from './saved-thread-log.ts'
import { indexCursor, recordLocator, searchScope, updateSearchIndex } from './search-cursor.ts'
import {
  collectLog,
  logExpression,
  logOperation,
  logRecordLimit,
  oversizedLog,
} from './thread-log.ts'
import type { LogQuery, makeLogSearch } from './thread-log.ts'
import { ToolFailure } from './tool-registry.ts'
import type { FileOperations } from './tool-registry.ts'

type QueryLog = Effect.Success<typeof makeLogSearch>

const counts = Schema.decodeUnknownEffect(
  Schema.Struct({
    user: Schema.Natural,
    assistant: Schema.Natural,
    tool: Schema.Natural,
  }),
)

const hits = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      sequence: Schema.Natural,
      reference: Schema.NullOr(Schema.Natural),
      locator: Schema.fromJsonString(Schema.Array(Schema.Json)),
    }),
  ),
)

const fileFilter = (sql: SqlClient.SqlClient, { file, operation }: LogQuery) => {
  const filters: Array<Statement.Fragment> = []

  if (file) {
    filters.push(sql`json_extract(f.value,'$.path')=${normalize(file)}`)
  }

  if (operation) {
    filters.push(sql`json_extract(f.value,'$.operation')=${logOperation(operation)}`)
  }

  return sql`EXISTS (SELECT 1 FROM json_each(r.files) f WHERE ${sql.and(filters)})`
}

const timeFilters = (sql: SqlClient.SqlClient, { since, until }: LogQuery) => [
  ...(since === undefined ? [] : [sql`r.recorded_at>=${since}`]),
  ...(until === undefined ? [] : [sql`r.recorded_at<=${until}`]),
]

const recordFilter = (sql: SqlClient.SqlClient, id: ThreadId, query: LogQuery) => {
  const filters = [
    ...timeFilters(sql, query),
    sql`r.thread_id=${id}`,
    sql`r.sequence BETWEEN ${query.from ?? 1} AND ${query.through ?? Number.MAX_SAFE_INTEGER}`,
  ]

  if (query.source) {
    filters.push(sql`r.source=${query.source}`)
  }

  if (query.signal) {
    filters.push(sql`(r.signals & ${signalBits[query.signal]}) != 0`)
  }

  if (query.tool) {
    filters.push(sql`r.tool=${query.tool}`)
  }

  if (query.file || query.operation) {
    filters.push(fileFilter(sql, query))
  }

  if (query.relatedTo !== undefined) {
    filters.push(
      sql`r.run_id=(SELECT run_id FROM thread_search_records WHERE thread_id=${id} AND sequence=${query.relatedTo})`,
    )
  }

  return sql.and(filters)
}

const maximumCandidates = 256

const localRanking = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  match: string,
  fileOperations: FileOperations,
  ranking: QueryLog,
  token: string,
  records: number,
) {
  const [common] = yield* sql`SELECT 1 FROM thread_search_terms t
    CROSS JOIN thread_search_records r ON r.id=t.rowid
    WHERE thread_search_terms MATCH ${match} AND r.thread_id=${id}
    LIMIT 1 OFFSET ${maximumCandidates}`

  if (!common) {
    return undefined
  }

  const cached = ranking.cached(id, token)

  if (cached) {
    return cached
  }

  const events = yield* readSavedLog(sql, id, {}).pipe(
    Effect.catchTag('ToolFailure', () => Effect.succeed(undefined)),
  )

  if (!events || events.some(isOutputPreview)) {
    return undefined
  }

  const log = collectLog(events, {}, fileOperations)

  if (log?.records.length !== records) {
    return undefined
  }

  return {
    ...log,
    records: log.records.map(({ sequence, label, recordedAt, text }) => ({
      sequence,
      label,
      recordedAt,
      text,
    })),
  }
})

const unfiltered = (query: LogQuery, records: number) =>
  records > maximumCandidates &&
  records <= logRecordLimit &&
  Object.keys(query).every((key) => key === 'search' || key === 'limit')

const select = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  query: LogQuery,
  expression: string,
  filename: string,
  fileOperations: FileOperations,
  ranking: QueryLog,
  access?: LogAccess,
) {
  const stamp = yield* indexCursor(sql, id)

  if (stamp.last !== stamp.after) {
    return undefined
  }

  const match = 'scope:' + searchScope(id) + ' AND body:(' + expression + ')'

  if (!access && stamp.token && unfiltered(query, stamp.records)) {
    const projection = yield* localRanking(
      sql,
      id,
      match,
      fileOperations,
      ranking,
      stamp.token,
      stamp.records,
    )

    if (projection) {
      return { projection, token: stamp.token }
    }
  }

  return yield* candidates(sql, id, query, filename, fileOperations, match, stamp, access)
})

const candidates = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  query: LogQuery,
  filename: string,
  fileOperations: FileOperations,
  match: string,
  stamp: Effect.Success<ReturnType<typeof indexCursor>>,
  access?: LogAccess,
) {
  const filter = recordFilter(sql, id, query)

  const [inventory] = yield* sql`SELECT
    COUNT(*) FILTER (WHERE source='user') AS user,
    COUNT(*) FILTER (WHERE source='assistant') AS assistant,
    COUNT(*) FILTER (WHERE source='tool') AS tool
    FROM thread_search_records r WHERE ${filter}`

  const found = yield* hits(
    yield* sql`
    SELECT r.sequence,r.reference,json_array(r.sequence,r.source,r.recorded_at,r.run_id,
      r.tool,r.files,r.reference,r.checksum,r.signals) AS locator FROM thread_search_terms t
    CROSS JOIN thread_search_records r ON r.id=t.rowid
    WHERE thread_search_terms MATCH ${match} AND ${filter}
    ORDER BY r.sequence LIMIT ${logRecordLimit + 1}`,
  )

  if (found.length > logRecordLimit) {
    return undefined
  }

  const positions = found.flatMap((row) =>
    row.reference ? [row.sequence, row.reference] : [row.sequence],
  )

  const selected = positions.length ? yield* readLogPositions(sql, id, positions) : []
  const events = yield* loadRetainedOutputs(sql, id, selected, 1, stamp.last, filename)
  const projected = collectLog(events, {}, fileOperations)

  if (!projected) {
    return yield* oversizedLog()
  }

  if (
    projected.records.length !== found.length ||
    projected.records.some((record, i) => !Bun.deepEquals(recordLocator(record), found[i]?.locator))
  ) {
    return { damaged: stamp.token }
  }

  const sharedFilter = query.signal ? { signal: query.signal } : {}

  const visible = access
    ? collectLog(sharedEvents(events), sharedFilter, fileOperations)
    : projected

  return (
    visible && { projection: { ...visible, counts: yield* counts(inventory) }, token: undefined }
  )
})

const indexedLookup = (
  reader: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
  filename: string,
  queryLog: QueryLog,
) =>
  Effect.fnUntraced(function* (
    id: ThreadId,
    query: LogQuery,
    expression: string,
    fileOperations: FileOperations,
    access?: LogAccess,
  ) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const page = yield* reader.withTransaction(
        Effect.andThen(
          authorizeIndex(reader, id, access),
          select(reader, id, query, expression, filename, fileOperations, queryLog, access),
        ),
      )

      if (page?.projection) {
        return yield* queryLog.rank(id, page.projection, expression, query.limit ?? 5, page.token)
      }

      if (page?.damaged) {
        yield* writer.withTransaction(
          Effect.andThen(
            authorizeIndex(writer, id, access),
            writer`DELETE FROM thread_search_state WHERE thread_id=${id} AND token=${page.damaged}`,
          ),
        )
      }

      if (!(yield* updateSearchIndex(reader, writer, id, filename, fileOperations, access))) {
        return undefined
      }
    }

    return undefined
  })

export const makeLogLookup = (
  reader: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
  filename: string,
  queryLog: QueryLog,
) => {
  const indexed = indexedLookup(reader, writer, filename, queryLog)

  return Effect.fnUntraced(function* (
    id: ThreadId,
    query: LogQuery,
    fileOperations: FileOperations,
    access?: LogAccess,
  ) {
    const expression = yield* logExpression(query)

    if (expression) {
      const result = yield* indexed(id, query, expression, fileOperations, access).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      )

      if (result) {
        return result
      }
    }

    const events = yield* reader
      .withTransaction(
        expression
          ? expandedLog(reader, id, query, filename, access)
          : visibleLog(reader, id, query, access),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === 'ToolFailure'
            ? error
            : new ToolFailure({ message: 'Could not read the thread events.' }),
        ),
      )

    return yield* queryLog.query(id, events, query, fileOperations)
  })
}
