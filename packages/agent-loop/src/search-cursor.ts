import type { ThreadId } from '@harness/contracts/ids'
import { Array as Arr, Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { historyRevisionCoverage } from './history-revisions.ts'
import { authorizeIndex } from './log-access.ts'
import type { LogAccess } from './log-access.ts'
import { isOutputPreview, loadRetainedOutputs } from './retained-output.ts'
import { readIndexEvents } from './saved-thread-log.ts'
import { collectLog, logSignals } from './thread-log.ts'
import type { LogRecord } from './thread-log.ts'
import type { FileOperations } from './tool-registry.ts'

const format = 4
const batchSize = 512
const batchBytes = 256 * 1024

const Stamp = Schema.Struct({
  schema: Schema.Int,
  revision: Schema.Natural,
  last: Schema.Natural,
  after: Schema.Natural,
  records: Schema.Natural,
  token: Schema.NullOr(Schema.String),
  previews: Schema.Literals([0, 1]),
  present: Schema.Natural,
})

type Cursor = typeof Stamp.Type

const decode = Schema.decodeUnknownEffect(Stamp)

const fingerprint = (
  id: ThreadId,
  revision: number,
  schema: number,
  through: number,
  records: number,
) =>
  Bun.hash.xxHash64(JSON.stringify([id, format, revision, schema, through, records])).toString(16)

const recordChecksum = (record: LogRecord) =>
  Bun.hash
    .xxHash64(
      record.text,
      Bun.hash.xxHash64(
        JSON.stringify([
          record.source,
          record.run,
          record.tool,
          record.sequence,
          record.recordedAt,
          record.reference,
          record.files,
        ]),
      ),
    )
    .toString(16)

export const searchScope = (id: ThreadId) => `t${Bun.hash.xxHash64(id).toString(16)}`

export const indexCursor = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  verified = false,
) {
  const present = verified
    ? sql`COALESCE(s.records,0)`
    : sql`CASE WHEN (SELECT COUNT(*) FROM thread_search_records r WHERE r.thread_id = ${id}) = s.records
        THEN (SELECT COUNT(*) FROM thread_search_terms WHERE thread_search_terms MATCH ${'scope:' + searchScope(id)})
        ELSE COALESCE(s.records,0)+1 END`

  const [row] = yield* sql`
    WITH current AS (
      SELECT (SELECT schema_version FROM pragma_schema_version) AS schema,
        COALESCE((SELECT revision FROM thread_history_revisions WHERE thread_id = ${id}),0) AS revision,
        COALESCE((SELECT MAX(sequence) FROM thread_events WHERE thread_id = ${id}),0) AS last
    )
    SELECT c.*, COALESCE(s.through,0) AS after, COALESCE(s.records,0) AS records, s.token,
      COALESCE(s.previews,0) AS previews,
      ${present} AS present
    FROM current c LEFT JOIN thread_search_state s ON s.thread_id=${id} AND s.format=${format}
      AND s.revision=c.revision AND s.schema_version=c.schema AND s.through<=c.last`

  const stamp = yield* decode(row)
  const { revision, schema, after, records, token } = stamp

  return token === fingerprint(id, revision, schema, after, records) && records === stamp.present
    ? stamp
    : { ...stamp, after: 0, records: 0, token: null, previews: 0 as const }
})

const changed = (before: Cursor, after: Cursor) =>
  before.schema !== after.schema ||
  before.revision !== after.revision ||
  before.token !== after.token

export const recordLocator = (record: LogRecord) => [
  record.sequence,
  record.source,
  record.recordedAt,
  record.run,
  record.tool,
  record.files.length ? JSON.stringify(record.files) : null,
  record.reference,
  recordChecksum(record),
  logSignals(record),
]

const Sizes = Schema.Array(Schema.Struct({ id: Schema.Int, sz: Schema.Uint8Array }))

const countWords = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  added: ReadonlyArray<{ readonly id: number }>,
) {
  const sizes = yield* Schema.decodeUnknownEffect(Sizes)(
    yield* sql`SELECT id,sz FROM thread_search_terms_docsize
      WHERE id IN (SELECT value FROM json_each(${JSON.stringify(added.map(({ id }) => id))}))`,
  )

  const words = sizes.map(({ id, sz }) => [
    id,
    sz.subarray(1).reduce((total, byte) => total * 128 + (byte & 127), 0),
  ])

  yield* sql`UPDATE thread_search_records SET words=json_extract(e.value,'$[1]')
    FROM json_each(${JSON.stringify(words)}) e WHERE thread_search_records.id=json_extract(e.value,'$[0]')`
})

const insertRecords = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  records: ReadonlyArray<LogRecord>,
) {
  const added = yield* sql<{ readonly id: number; readonly sequence: number }>`
    INSERT INTO thread_search_records(thread_id,sequence,source,recorded_at,run_id,tool,files,reference,checksum,signals,characters)
    SELECT ${id},json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),
      json_extract(value,'$[3]'),json_extract(value,'$[4]'),json_extract(value,'$[5]'),
      json_extract(value,'$[6]'),json_extract(value,'$[7]'),json_extract(value,'$[8]'),json_extract(value,'$[9]')
      FROM json_each(${JSON.stringify(records.map((record) => [...recordLocator(record), record.text.length]))})
      WHERE true ON CONFLICT(thread_id,sequence) DO NOTHING RETURNING id,sequence`

  const inputs = new Map(records.map((record) => [record.sequence, record.text]))
  const scope = searchScope(id)
  const pending: Array<{ rowid: number; scope: string; body: string }> = []
  let bytes = 0

  const flush = () =>
    Arr.isArrayNonEmpty(pending)
      ? sql`INSERT INTO thread_search_terms ${sql.insert(pending)}`
      : Effect.void

  for (const row of added) {
    const text = inputs.get(row.sequence)

    if (text === undefined) {
      return yield* Effect.fail('Missing search input')
    }

    pending.push({ rowid: row.id, scope, body: text.replaceAll('\0', ' ') })

    bytes += Buffer.byteLength(text)

    if (bytes >= batchBytes) {
      yield* flush()

      pending.length = 0

      bytes = 0
    }
  }

  yield* flush()

  yield* countWords(sql, added)

  return added.length
})

type IndexPage = {
  readonly through: number
  readonly records: ReadonlyArray<LogRecord>
  readonly previews: boolean
}

const save = Effect.fnUntraced(function* (
  writer: SqlClient.SqlClient,
  id: ThreadId,
  cursor: Cursor,
  { through, records, previews }: IndexPage,
  verified: boolean,
) {
  if (changed(cursor, yield* indexCursor(writer, id, verified))) {
    return false
  }

  if (!cursor.after) {
    yield* writer`DELETE FROM thread_search_state WHERE thread_id=${id}`

    yield* writer`DELETE FROM thread_search_records WHERE thread_id=${id}`
  }

  const total = cursor.records + (yield* insertRecords(writer, id, records))
  const { schema, revision } = cursor
  const token = fingerprint(id, revision, schema, through, total)

  yield* writer`INSERT INTO thread_search_state(thread_id,format,revision,schema_version,through,records,token,previews)
    VALUES(${id},${format},${revision},${schema},${through},${total},${token},${Number(previews || cursor.previews)})
    ON CONFLICT(thread_id) DO UPDATE SET format=excluded.format,revision=excluded.revision,
      schema_version=excluded.schema_version,through=excluded.through,records=excluded.records,token=excluded.token,
      previews=excluded.previews`

  return true
})

const window = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  id: ThreadId,
  cursor: Cursor,
  filename: string,
  size: number,
  fileOperations: FileOperations,
) {
  const [next] = yield* reader<{ readonly through: number | null }>`
    SELECT MAX(sequence) AS through FROM (
      SELECT sequence FROM thread_events WHERE thread_id=${id} AND sequence>${cursor.after}
        AND sequence<=${cursor.last} ORDER BY sequence LIMIT ${size}
    )`

  if (!next?.through) {
    return undefined
  }

  const { through } = next
  const events = yield* readIndexEvents(reader, id, cursor.after, through, through === cursor.last)
  const full = yield* loadRetainedOutputs(reader, id, events, 1, through, filename)
  const log = collectLog(full, {}, fileOperations)

  return (
    log && {
      through: events.at(-1)?.sequence ?? through,
      records: log.records,
      previews: events.some(isOutputPreview),
    }
  )
})

const nextPage = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  id: ThreadId,
  filename: string,
  fileOperations: FileOperations,
  verified: boolean,
) {
  const cursor = yield* indexCursor(reader, id, verified)

  if (cursor.after === cursor.last) {
    return { cursor }
  }

  if (!cursor.after && !(yield* historyRevisionCoverage(reader)).ready) {
    return undefined
  }

  for (let size = batchSize; size >= 1; size = Math.floor(size / 2)) {
    const page = yield* window(reader, id, cursor, filename, size, fileOperations).pipe(
      Effect.catchTag('ToolFailure', () => Effect.succeed(undefined)),
    )

    if (page) {
      return { cursor, page }
    }
  }

  return undefined
})

export const updateSearchIndex = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
  id: ThreadId,
  filename: string,
  fileOperations: FileOperations,
  access?: LogAccess,
) {
  let conflicts = 0
  let verified = false

  while (conflicts < 3) {
    const batch = yield* reader.withTransaction(
      Effect.andThen(
        authorizeIndex(reader, id, access),
        nextPage(reader, id, filename, fileOperations, verified),
      ),
    )

    if (!batch) {
      return false
    }

    const { cursor, page } = batch

    if (!page) {
      return true
    }

    const saved = yield* writer.withTransaction(
      Effect.andThen(authorizeIndex(writer, id, access), save(writer, id, cursor, page, verified)),
    )

    verified = true

    if (!saved) {
      verified = false

      conflicts++
    } else if (page.through === cursor.last) {
      return true
    }

    yield* Effect.yieldNow
  }

  return false
})
