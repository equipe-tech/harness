import { RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { threadReference } from '@harness/contracts/mention'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { toolSourceSequences } from './archived-tool-sources.ts'
import { callKey, waitedCell, waitToolName } from './cell-collection.ts'
import type { CachedHistory } from './history-retention.ts'
import { permittedBounds, sharedEvents } from './log-access.ts'
import type { LogAccess } from './log-access.ts'
import { cellStart, runStart, sourceEvents, sourceFilter } from './log-event-selection.ts'
import { recallToolName } from './recall-records.ts'
import { loadRetainedOutputs } from './retained-output.ts'
import { readHistoryRows } from './saved-thread-history.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { lifecycleEvent, receiptEvent } from './thread-event-filters.ts'
import { logRecordLimit } from './thread-log.ts'
import type { LogQuery, SavedLogQuery } from './thread-log.ts'
import { ToolFailure, toolFailureOr } from './tool-registry.ts'
import { workerInputPrefixes } from './worker-input-id.ts'

export const referencesInRun = (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
  run: RunId,
  source: ThreadId,
) => sql`
  SELECT 1 FROM thread_events a INDEXED BY thread_events_lifecycle
  CROSS JOIN thread_events q INDEXED BY thread_events_input_receipt
  WHERE a.thread_id = ${caller} AND ${lifecycleEvent(sql, sql`a.payload`)}
    AND json_extract(a.payload, '$._tag') = 'InputAccepted'
    AND json_extract(a.payload, '$.runId') = ${run}
    AND q.thread_id = a.thread_id AND ${receiptEvent(sql, sql`q.payload`)}
    AND json_extract(q.payload, '$.inputId') = json_extract(a.payload, '$.inputId')
    AND q.sequence < a.sequence AND json_extract(q.payload, '$._tag') = 'InputQueued'
    AND json_type(q.payload, '$.inputId') = 'text' AND json_extract(q.payload, '$.inputId') <> ''
    AND json_type(q.payload, '$.continuation') IS NULL
    AND json_type(q.payload, '$.origin') IS NULL
    AND json_type(q.payload, '$.text') = 'text'
    AND ${sql.and(workerInputPrefixes.map((prefix) => sql`instr(json_extract(q.payload, '$.inputId'), ${prefix}) <> 1`))}
    AND instr(json_extract(q.payload, '$.text'), ${threadReference(source)}) > 0
  LIMIT 1
`

const logByteLimit = 32 * 1024 * 1024

const readBatches = (sql: SqlClient.SqlClient, id: ThreadId, tools = true) => {
  const bytes = tools
    ? sql`CASE WHEN output_zstd IS NULL THEN octet_length(payload)
        ELSE coalesce(json_extract(payload, '$.outcome.zstd.bytes'), ${logByteLimit + 1}) END`
    : sql`octet_length(payload)`

  const output = tools ? sql`e.output_zstd` : sql`NULL`

  let remainingBytes = logByteLimit
  let remainingRows = 3 * logRecordLimit

  return Effect.fnUntraced(function* (
    filter: Statement.Fragment,
    limit = remainingRows,
    events = sql`thread_events`,
  ) {
    const selected = yield* sql<SavedRow & { readonly total: number }>`
      WITH picked AS MATERIALIZED (
        SELECT sequence, ${bytes} AS bytes FROM ${events}
        WHERE thread_id = ${id} AND ${filter}
        ORDER BY sequence LIMIT ${limit + 1}
      ), cost AS (
        SELECT COUNT(*) AS records, SUM(bytes) AS total FROM picked
      )
      SELECT e.sequence, e.payload, e.recorded_at AS recordedAt, ${output} AS output_zstd, cost.total
      FROM cost LEFT JOIN thread_events e
        ON cost.records <= ${limit} AND cost.total <= ${remainingBytes}
        AND e.thread_id = ${id} AND e.sequence IN (SELECT sequence FROM picked)
      WHERE cost.records > 0
    `

    if (selected[0]?.payload === null) {
      return yield* new ToolFailure({
        message: 'Log exceeds the read budget. Narrow from, through or source.',
      })
    }

    remainingBytes -= selected[0]?.total ?? 0

    remainingRows -= selected.length

    return (yield* readHistoryRows(selected, 0)).events
  })
}

type Finished = Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>

const toolMetadata = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  read: ReturnType<typeof readBatches>,
  results: ReadonlyArray<Finished>,
  through: number,
) {
  const runs = new Set(results.map(({ runId }) => runId))

  const calls = results.map(({ runId, toolCallId, nested }) => [
    runId,
    toolCallId,
    nested?.cellId ?? '',
  ])

  const metadata = yield* read(sql`
    sequence >= ${runStart(sql, id, runs, through)} AND sequence < ${through} AND CASE WHEN json_valid(payload) THEN
      (json_extract(payload, '$._tag') = 'CellStarted'
        OR (json_extract(payload, '$._tag') = 'ItemCompleted' AND json_extract(payload, '$.item._tag') = 'ToolCall')
        OR (json_extract(payload, '$._tag') = 'ToolCallStarted' AND json_type(payload, '$.nested') = 'object'))
      AND (
        json_extract(payload, '$.runId'),
        coalesce(json_extract(payload, '$.item.toolCallId'), json_extract(payload, '$.toolCallId')),
        coalesce(json_extract(payload, '$.nested.cellId'), '')
      ) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
        FROM json_each(${JSON.stringify(calls)})) END
  `)

  const cells = new Set(
    metadata.flatMap((event) => {
      if (event._tag === 'CellStarted') {
        return [event.cellId]
      }

      return event._tag === 'ItemCompleted' && event.item._tag === 'ToolCall'
        ? Option.toArray(waitedCell(event.item))
        : []
    }),
  )

  if (cells.size === 0) {
    return metadata
  }

  const nested = yield* read(sql`
    sequence >= ${yield* cellStart(sql, id, runs, cells, through)} AND sequence < ${through} AND CASE WHEN json_valid(payload) THEN
      json_extract(payload, '$._tag') = 'ToolCallStarted'
      AND json_extract(payload, '$.nested.name') = ${recallToolName}
      AND json_extract(payload, '$.nested.cellId') IN (SELECT value FROM json_each(${JSON.stringify([...cells])}))
      AND sequence NOT IN (SELECT value FROM json_each(${JSON.stringify(metadata.map((event) => event.sequence))})) END
  `)

  return metadata.concat(nested)
})

export const readLogPositions = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  positions: ReadonlyArray<number>,
) {
  const read = readBatches(sql, id)

  const events = yield* read(
    sql`sequence IN (SELECT value FROM json_each(${JSON.stringify(positions)}))`,
  )

  const withImages = events
    .filter((event) => event._tag === 'ToolCallFinished')
    .filter((event) => event.cellDelivery?.images?.length)

  if (withImages.length > 0) {
    const known = new Set(events.map((event) => event.sequence))
    const last = withImages.reduce((max, { sequence }) => Math.max(max, sequence), 0)
    const metadata = yield* toolMetadata(sql, id, read, withImages, last)

    events.push(...metadata.filter((event) => !known.has(event.sequence)))
  }

  return events.sort((left, right) => left.sequence - right.sequence)
})

const previousCalls = (events: ReadonlyArray<ThreadEvent>) => {
  const known = new Set<string>()
  const missing: Array<Finished> = []

  for (const event of events) {
    if (event._tag === 'ItemCompleted' && event.item._tag === 'ToolCall') {
      if (event.item.name !== waitToolName) {
        known.add(callKey(event.runId, event.item.toolCallId))
      }
    } else if (event._tag === 'ToolCallStarted' && event.nested) {
      known.add(callKey(event.runId, event.toolCallId, event.nested.cellId))
    } else if (
      event._tag === 'ToolCallFinished' &&
      !known.has(callKey(event.runId, event.toolCallId, event.nested?.cellId))
    ) {
      missing.push(event)
    }
  }

  return missing
}

export const readIndexEvents = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  after: number,
  through: number,
  final: boolean,
) {
  const read = readBatches(sql, id)
  const page = yield* read(sql`sequence > ${after} AND sequence <= ${through}`)

  page.sort((left, right) => left.sequence - right.sequence)

  if (!final) {
    const close = page.findLastIndex(
      (event) => event._tag === 'RunEnded' || event._tag === 'RunCancelled',
    )

    if (close >= page.length / 2) {
      page.length = close + 1
    }
  }

  if (!after) {
    return page
  }

  const queued = new Set(
    page.flatMap((event) => (event._tag === 'InputQueued' ? [event.inputId] : [])),
  )

  const delayed = page.flatMap((event) =>
    event._tag === 'InputAccepted' && !queued.has(event.inputId) ? [event.inputId] : [],
  )

  const missing = previousCalls(page)

  if (!delayed.length && !missing.length) {
    return page
  }

  const inputFilter = sql`sequence <= ${after} AND ${receiptEvent(sql)}
    AND json_extract(payload,'$.inputId') IN (SELECT value FROM json_each(${JSON.stringify(delayed)}))
    AND json_extract(payload,'$._tag')='InputQueued'`

  const receipts = sql`thread_events INDEXED BY thread_events_input_receipt`
  const inputs = delayed.length ? yield* read(inputFilter, undefined, receipts) : []

  const calls = missing.length ? yield* toolMetadata(sql, id, read, missing, through + 1) : []

  return page
    .concat(
      inputs,
      calls.filter((event) => event.sequence <= after),
    )
    .sort((left, right) => left.sequence - right.sequence)
})

const includesTools = (source: LogQuery['source']) => source === undefined || source === 'tool'

export const readSavedLog = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  { source, from = 1, through = Number.MAX_SAFE_INTEGER, relatedTo, anchor }: SavedLogQuery,
) {
  const read = readBatches(
    sql,
    id,
    includesTools(source) || (relatedTo !== undefined && includesTools(anchor)),
  )

  const selected = sql`sequence BETWEEN ${from} AND ${through}`

  let events = yield* read(
    sql`${selected} AND ${sourceFilter(sql, source)}`,
    logRecordLimit,
    sourceEvents(sql, source),
  )

  if (relatedTo !== undefined && !events.some((event) => event.sequence === relatedTo)) {
    events = events.concat(
      yield* read(sql`sequence = ${relatedTo} AND ${sourceFilter(sql, anchor)}`),
    )
  }

  const inputs = events.flatMap((event) => (event._tag === 'InputQueued' ? [event.inputId] : []))
  const results = events.filter((event) => event._tag === 'ToolCallFinished')

  if (inputs.length > 0) {
    const acceptances = yield* read(sql`
      sequence >= ${Math.min(from, relatedTo ?? from)} AND ${lifecycleEvent(sql)}
      AND json_extract(payload, '$._tag') = 'InputAccepted'
      AND json_extract(payload, '$.inputId') IN (SELECT value FROM json_each(${JSON.stringify(inputs)}))
    `)

    events = events.concat(acceptances)
  }

  if (results.length > 0) {
    const last = results.reduce((max, result) => Math.max(max, result.sequence), 0)

    events = events.concat(yield* toolMetadata(sql, id, read, results, last))
  }

  return events.sort((left, right) => left.sequence - right.sequence)
})

const toolSourceLimit = 128

const cachedSources = (history: CachedHistory, sequences: ReadonlySet<number>, after: number) => {
  const prefix = history.prefix?.events

  if (!prefix || prefix.at(-1)?.sequence !== after) {
    return undefined
  }

  const events: Array<ThreadEvent> = []

  for (const sequence of sequences) {
    const event = prefix[sequence - 1]

    if (event?.sequence !== sequence) {
      return undefined
    }

    events.push(event)
  }

  return events.sort((left, right) => left.sequence - right.sequence)
}

const readToolSources = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  target: Pick<Finished, 'sequence' | 'runId'>,
  history: CachedHistory,
) {
  const selected = toolSourceSequences(history, target, toolSourceLimit)

  if (!selected) {
    return undefined
  }

  const { sequences, after } = selected

  const unchanged = sql`
    (SELECT schema_version FROM pragma_schema_version) = ${history.schema}
    AND COALESCE((SELECT revision FROM thread_history_revisions WHERE thread_id = ${thread}), 0) = ${history.revision}
  `

  const cached = cachedSources(history, sequences, after)

  if (cached) {
    const [current] = yield* sql`
      SELECT 1 WHERE ${unchanged}
        AND NOT EXISTS (SELECT 1 FROM thread_events WHERE thread_id = ${thread} AND sequence > ${after})
    `

    if (current) {
      return cached
    }
  }

  const events = yield* readBatches(sql, thread)(
    sql`
      ${unchanged}
      AND sequence IN (
        WITH positions(sequence) AS MATERIALIZED (
          SELECT value FROM json_each(${JSON.stringify([...sequences])})
          UNION ALL
          SELECT sequence FROM thread_events WHERE thread_id = ${thread} AND sequence > ${after}
          LIMIT ${toolSourceLimit + 1}
        ), routing AS MATERIALIZED (
          SELECT e.sequence, json_extract(e.payload, '$.toolCallId', '$.item.toolCallId', '$.nested.name') AS calls
          FROM positions p CROSS JOIN thread_events e
          WHERE e.thread_id = ${thread} AND e.sequence = p.sequence
        ), target AS (
          SELECT json_extract(payload, '$.toolCallId') AS call, json_extract(payload, '$.nested.cellId') AS nested
          FROM thread_events WHERE thread_id = ${thread} AND sequence = ${target.sequence}
        ), matching AS MATERIALIZED (
          SELECT r.sequence,
            CASE json_extract(e.payload, '$._tag')
              WHEN 'CellStarted' THEN json_extract(e.payload, '$.cellId')
              WHEN 'ItemCompleted' THEN CASE WHEN json_extract(e.payload, '$.item.name') = ${waitToolName}
                THEN json_extract(e.payload, '$.item.arguments.cell_id') END
            END AS observed
          FROM target t CROSS JOIN routing r CROSS JOIN thread_events e
          WHERE (SELECT COUNT(*) FROM routing) <= ${toolSourceLimit}
            AND (SELECT COUNT(*) FROM routing WHERE sequence <= ${after}) = ${sequences.size}
            AND coalesce(json_extract(r.calls, '$[0]'), json_extract(r.calls, '$[1]')) = t.call
            AND e.thread_id = ${thread} AND e.sequence = r.sequence
            AND json_extract(e.payload, '$.nested.cellId') IS t.nested
            AND json_extract(e.payload, '$.runId') = ${target.runId}
        )
        SELECT sequence FROM matching
        UNION ALL
        SELECT r.sequence FROM routing r CROSS JOIN thread_events e
        WHERE json_extract(r.calls, '$[2]') = ${recallToolName}
          AND e.thread_id = ${thread} AND e.sequence = r.sequence
          AND json_extract(e.payload, '$.nested.cellId') IN (SELECT observed FROM matching)
      )
    `,
    toolSourceLimit,
  ).pipe(Effect.catchTag('ToolFailure', () => Effect.succeed([])))

  const source = events.find((event) => event.sequence === target.sequence)

  if (source?._tag !== 'ToolCallFinished' || source.runId !== target.runId) {
    return undefined
  }

  return events.sort((left, right) => left.sequence - right.sequence)
})

const isRunId = Schema.is(RunId)

const independent = ([event, next]: ReadonlyArray<ThreadEvent>) =>
  event?._tag !== 'InputQueued' ||
  (next?._tag === 'InputAccepted' && event.inputId === next.inputId)

export const readEventSources = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  sequence: number,
  history?: CachedHistory,
) {
  const rows = yield* sql<SavedRow & { readonly runId: unknown }>`
    WITH target AS MATERIALIZED (
      SELECT sequence, length(CAST(payload AS BLOB)) AS bytes,
        CASE WHEN length(CAST(payload AS BLOB)) <= ${logByteLimit}
          THEN json_extract(payload, '$._tag') END AS tag
      FROM thread_events
      WHERE thread_id = ${thread} AND sequence = ${sequence}
    )
    SELECT e.sequence AS sequence, e.recorded_at AS recordedAt,
      CASE WHEN t.tag IN ('ItemCompleted', 'QuestionAnswered', 'InputQueued') THEN e.payload END AS payload,
      CASE WHEN t.tag = 'ToolCallFinished' THEN json_extract(e.payload, '$.runId') END AS runId
    FROM target t CROSS JOIN thread_events e
    WHERE e.thread_id = ${thread} AND e.sequence = t.sequence
    UNION ALL
    SELECT a.sequence, a.recorded_at, a.payload, NULL
    FROM target t CROSS JOIN thread_events a
    WHERE t.tag = 'InputQueued' AND a.thread_id = ${thread} AND a.sequence = t.sequence + 1
      AND CASE WHEN t.bytes + length(CAST(a.payload AS BLOB)) <= ${logByteLimit}
        THEN json_extract(a.payload, '$._tag') = 'InputAccepted' END
    ORDER BY sequence
  `

  const [target] = rows

  if (target?.payload === null) {
    return history && isRunId(target.runId)
      ? yield* readToolSources(sql, thread, { sequence, runId: target.runId }, history)
      : undefined
  }

  const { events } = yield* readHistoryRows(rows, 0)

  return independent(events) ? events : undefined
})

export const visibleLog = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  query: LogQuery,
  access?: LogAccess,
) {
  const events = yield* readSavedLog(sql, id, yield* permittedBounds(sql, id, query, access))

  return access ? sharedEvents(events) : events
})

export const expandedLog = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  query: LogQuery,
  filename: string,
  access?: LogAccess,
) {
  const events = yield* visibleLog(sql, id, query, access)

  return yield* loadRetainedOutputs(sql, id, events, 1, Number.MAX_SAFE_INTEGER, filename)
})

export const makeLogReader =
  (sql: SqlClient.SqlClient, filename: string) =>
  (id: ThreadId, query: LogQuery, access?: LogAccess) =>
    sql
      .withTransaction(
        access ? expandedLog(sql, id, query, filename, access) : readSavedLog(sql, id, query),
      )
      .pipe(Effect.mapError(toolFailureOr('Could not read the thread events.')))
