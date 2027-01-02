import { normalize } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Semaphore } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { signalBits } from './evidence-signals.ts'
import { authorizeIndex, indexedBounds, sharedEvents } from './log-access.ts'
import type { LogAccess } from './log-access.ts'
import { loadRetainedOutputs } from './retained-output.ts'
import {
  hasSplitWord,
  hitColumns,
  inventory,
  locatedHits,
  matchingTexts,
  rankSavedRecords,
} from './saved-ranking.ts'
import { expandedLog, readLogPositions, visibleLog } from './saved-thread-log.ts'
import { indexCursor, recordLocator, searchScope, updateSearchIndex } from './search-cursor.ts'
import {
  collectLog,
  logExpression,
  logOperation,
  logRecordLimit,
  logWords,
  oversizedLog,
} from './thread-log.ts'
import type { GrantedLogQuery, LogQuery, LogRecord, makeLogSearch } from './thread-log.ts'
import { rewoundAfter } from './thread-rewinds.ts'
import { toolFailureOr } from './tool-registry.ts'
import type { FileOperations } from './tool-registry.ts'

type QueryLog = Effect.Success<typeof makeLogSearch>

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

const recordFilter = (sql: SqlClient.SqlClient, id: ThreadId, query: GrantedLogQuery<LogQuery>) => {
  const filters = [
    ...timeFilters(sql, query),
    sql`r.thread_id=${id}`,
    sql`r.sequence BETWEEN ${query.from ?? 1} AND ${query.through ?? Number.MAX_SAFE_INTEGER}`,
  ]

  if (query.grantedThrough !== undefined) {
    filters.push(sql`COALESCE(r.reference,0)<=${query.grantedThrough}`)
  }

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

type SavedSearch = {
  readonly sql: SqlClient.SqlClient
  readonly id: ThreadId
  readonly query: GrantedLogQuery<LogQuery>
  readonly filename: string
  readonly fileOperations: FileOperations
  readonly expression: string
  readonly match: string
  readonly stamp: Effect.Success<ReturnType<typeof indexCursor>>
}

const verifiedRecords = Effect.fnUntraced(function* (
  { sql, id, filename, fileOperations, stamp }: SavedSearch,
  found: Effect.Success<ReturnType<typeof locatedHits>>,
) {
  const positions = found.flatMap((row) =>
    row.reference ? [row.sequence, row.reference] : [row.sequence],
  )

  const selected = positions.length ? yield* readLogPositions(sql, id, positions) : []
  const events = yield* loadRetainedOutputs(sql, id, selected, 1, stamp.last, filename)
  const projection = collectLog(events, {}, fileOperations)

  if (!projection) {
    return yield* oversizedLog()
  }

  const intact =
    projection.records.length === found.length &&
    projection.records.every((record, i) =>
      Bun.deepEquals(recordLocator(record), found[i]?.locator),
    )

  return intact ? { events, projection } : undefined
})

const unfiltered = (query: LogQuery) =>
  Object.keys(query).every((key) => key === 'search' || key === 'limit')

const localMatches = Effect.fnUntraced(function* (search: SavedSearch) {
  const { sql, id, query, match, stamp } = search

  const { counts, top, more } = yield* rankSavedRecords(sql, {
    match,
    words: logWords(query.search),
    filter: recordFilter(sql, id, query),
    wholeThread: !stamp.previews && unfiltered(query),
    limit: query.limit ?? 5,
  })

  const found = yield* verifiedRecords(
    search,
    top.toSorted((left, right) => left.sequence - right.sequence),
  )

  return found
    ? {
        projection: { ...found.projection, counts },
        ranking: { order: top.map(({ sequence }) => sequence), more },
        token: stamp.token,
      }
    : { token: stamp.token }
})

const permittedMatches = (
  indexed: ReadonlyArray<LogRecord>,
  permitted: ReadonlyArray<LogRecord>,
  expression: string,
) => {
  const texts = new Map(indexed.map(({ sequence, text }) => [sequence, text]))
  const redacted = permitted.filter(({ sequence, text }) => texts.get(sequence) !== text)

  const matching = matchingTexts(
    redacted.map(({ text }) => text),
    expression,
  )

  const hidden = new Set(redacted.filter((_, position) => !matching.has(position)))

  return permitted.filter((record) => !hidden.has(record))
}

const sharedMatches = Effect.fnUntraced(function* (search: SavedSearch) {
  const { sql, id, query, match, stamp, fileOperations, expression } = search
  const filter = recordFilter(sql, id, query)
  const { counts } = yield* inventory(sql, filter)

  const found = yield* locatedHits(
    yield* sql`
    SELECT ${hitColumns(sql)} FROM thread_search_terms t
    CROSS JOIN thread_search_records r ON r.id=t.rowid
    WHERE thread_search_terms MATCH ${match} AND ${filter}
    ORDER BY r.sequence LIMIT ${logRecordLimit + 1}`,
  )

  if (found.length > logRecordLimit) {
    return undefined
  }

  const verified = yield* verifiedRecords(search, found)

  if (!verified) {
    return { token: stamp.token }
  }

  const visible = collectLog(sharedEvents(verified.events), {}, fileOperations)

  if (!visible) {
    return undefined
  }

  const records = permittedMatches(verified.projection.records, visible.records, expression)

  return { projection: { ...visible, records, counts }, ranking: undefined, token: stamp.token }
})

const select = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  query: GrantedLogQuery<LogQuery>,
  expression: string,
  filename: string,
  fileOperations: FileOperations,
  access?: LogAccess,
) {
  const { grantedThrough } = query

  if (grantedThrough !== undefined && (yield* rewoundAfter(sql, id, grantedThrough))) {
    return undefined
  }

  const stamp = yield* indexCursor(sql, id)

  if (stamp.last !== stamp.after) {
    return undefined
  }

  const match = 'scope:' + searchScope(id) + ' AND body:(' + expression + ')'
  const search = { sql, id, query, filename, fileOperations, expression, match, stamp }

  return yield* access ? sharedMatches(search) : localMatches(search)
})

const rankPage = Effect.fnUntraced(function* (
  queryLog: QueryLog,
  id: ThreadId,
  query: LogQuery,
  expression: string,
  { projection, ranking }: NonNullable<Effect.Success<ReturnType<typeof select>>>,
) {
  if (!projection) {
    return undefined
  }

  const result = yield* queryLog.rank(id, projection, expression, query.limit ?? 5, ranking)

  return ranking && result.events.length !== ranking.order.length ? undefined : result
})

const indexedLookup = (
  reader: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
  filename: string,
  queryLog: QueryLog,
) => {
  const ranking = Semaphore.makeUnsafe(1)

  return Effect.fnUntraced(function* (
    id: ThreadId,
    query: LogQuery,
    expression: string,
    fileOperations: FileOperations,
    access?: LogAccess,
  ) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const lookup = reader.withTransaction(
        Effect.flatMap(indexedBounds(reader, id, query, access), (permitted) =>
          select(reader, id, permitted, expression, filename, fileOperations, access),
        ),
      )

      const page = yield* access ? lookup : ranking.withPermit(lookup)

      const result = page && (yield* rankPage(queryLog, id, query, expression, page))

      if (result) {
        return result
      }

      if (page) {
        yield* writer.withTransaction(
          Effect.andThen(
            authorizeIndex(writer, id, access),
            writer`DELETE FROM thread_search_state WHERE thread_id=${id} AND token=${page.token}`,
          ),
        )
      }

      if (!(yield* updateSearchIndex(reader, writer, id, filename, fileOperations, access))) {
        return undefined
      }
    }

    return undefined
  })
}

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

    if (expression && !(access && hasSplitWord(logWords(query.search)))) {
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
      .pipe(Effect.mapError(toolFailureOr('Could not read the thread events.')))

    return yield* queryLog.query(id, events, query, fileOperations)
  })
}
