import { endianness } from 'node:os'

import type { ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { Effect, Exit, Fiber, Option, Queue, Schema } from 'effect'
import type { Cause } from 'effect'
import type { SqlClient } from 'effect/sql'

import { activeRows } from './active-history.ts'
import { ToolSourceBytes } from './archived-tool-sources.ts'
import { WriterOperation } from './database-statements.ts'
import { followHistory } from './history-lineage.ts'
import type { CachedHistory } from './history-retention.ts'
import {
  ArchivedIds,
  identifierCharacters,
  needsFullHistory,
  reopensArchive,
} from './run-history.ts'
import type { Archive, RunRead } from './run-history.ts'
import { readHistoryRows } from './saved-thread-history.ts'
import type { SavedRow } from './saved-thread-history.ts'

const maxBytes = 2 * 1024 * 1024

type TextAllowance = (rows: ReadonlyArray<SavedRow>) => number

const Fingerprints = Schema.Uint8ArrayFromBase64.check(
  Schema.makeFilter((bytes) => bytes.byteLength % BigUint64Array.BYTES_PER_ELEMENT === 0),
)

const fields = {
  endian: Schema.Literal(endianness()),
  schema: Schema.Int,
  revision: Schema.Natural,
  through: ThreadSequence,
  count: ThreadSequence,
  cut: Schema.Struct({ sequence: ThreadSequence, firstKept: ThreadSequence }),
  earlier: Schema.Array(ThreadSequence),
  runs: Fingerprints,
  inputs: Fingerprints,
  responses: Fingerprints,
  cells: Fingerprints,
  journals: Fingerprints,
  drafts: Fingerprints,
}

const Checkpoint = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ format: Schema.Literal(1), ...fields }),
    Schema.Struct({ format: Schema.Literal(2), ...fields, toolSources: ToolSourceBytes }),
  ]),
)

type Checkpoint = typeof Checkpoint.Type

const encode = Schema.encodeOption(Checkpoint)
const decode = Schema.decodeUnknownOption(Checkpoint)

const checksum = (id: ThreadId, text: string) =>
  Bun.hash.wyhash(text, Bun.hash.wyhash(id)).toString(16)

const encodeCheckpoint = (checkpoint: Checkpoint, sources: Uint32Array | undefined) => {
  const withinBudget = (data: Checkpoint) =>
    encode(data).pipe(Option.filter((text) => text.length <= maxBytes))

  return sources
    ? withinBudget({ ...checkpoint, format: 2, toolSources: new Uint8Array(sources.buffer) }).pipe(
        Option.orElse(() => withinBudget(checkpoint)),
      )
    : withinBudget(checkpoint)
}

const save = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  { events, schema, revision }: CachedHistory,
  archive: Archive,
) {
  const through = events.at(-1)?.sequence

  const indexBytes = identifierCharacters(archive) * Uint16Array.BYTES_PER_ELEMENT

  if (through === undefined || indexBytes - (archive.toolSources?.byteLength ?? 0) > maxBytes) {
    return
  }

  const earlier: Array<number> = []

  for (const event of events) {
    if (event.sequence >= archive.cut.firstKept) {
      break
    }

    earlier.push(event.sequence)
  }

  const checkpoint: Checkpoint = {
    format: 1,
    endian: endianness(),
    schema,
    revision,
    through,
    count: events.length,
    cut: archive.cut,
    earlier,
    runs: archive.runs.bytes,
    inputs: archive.inputs.bytes,
    responses: archive.responses.bytes,
    cells: archive.cells.bytes,
    journals: archive.journals.bytes,
    drafts: archive.drafts.bytes,
  }

  const encoded = encodeCheckpoint(
    checkpoint,
    indexBytes <= maxBytes ? archive.toolSources : undefined,
  )

  if (Option.isNone(encoded)) {
    return
  }

  const text = encoded.value

  const saved = yield* sql`
    INSERT INTO thread_history_revisions (thread_id, revision, checkpoint, checksum)
    SELECT ${id}, ${revision}, ${text}, ${checksum(id, text)}
    WHERE (SELECT schema_version FROM pragma_schema_version) = ${schema}
      AND COALESCE((SELECT revision FROM thread_history_revisions WHERE thread_id = ${id}), 0) = ${revision}
    ON CONFLICT (thread_id) DO UPDATE SET checkpoint = excluded.checkpoint, checksum = excluded.checksum
    RETURNING revision
  `

  return saved.length === 1
})

const archiveOf = (data: Checkpoint): Archive => ({
  cut: data.cut,
  toolSources:
    data.format === 2 ? new Uint32Array(new Uint8Array(data.toolSources).buffer) : undefined,
  runs: new ArchivedIds(data.runs),
  inputs: new ArchivedIds(data.inputs),
  responses: new ArchivedIds(data.responses),
  cells: new ArchivedIds(data.cells),
  journals: new ArchivedIds(data.journals),
  drafts: new ArchivedIds(data.drafts),
})

type Candidate = SavedRow & { readonly checksum: string | null }

export const selectColdHistory = (sql: SqlClient.SqlClient, id: ThreadId) =>
  sql<Candidate>`
    WITH candidate AS MATERIALIZED (
      SELECT ${0} AS sequence, NULL AS recordedAt, checkpoint AS payload, NULL AS output_zstd, checksum, revision,
        (SELECT schema_version FROM pragma_schema_version) AS schema
      FROM thread_history_revisions
      WHERE thread_id = ${id} AND typeof(checkpoint) = 'text'
        AND octet_length(checkpoint) <= ${maxBytes}
        AND typeof(checksum) = 'text' AND octet_length(checksum) BETWEEN 1 AND 16
    )
    SELECT * FROM candidate
    UNION ALL
    SELECT sequence, recorded_at AS recordedAt, payload, output_zstd, NULL AS checksum,
      COALESCE((SELECT revision FROM thread_history_revisions WHERE thread_id = ${id}), 0) AS revision,
      (SELECT schema_version FROM pragma_schema_version) AS schema
    FROM thread_events
    WHERE thread_id = (SELECT ${id} WHERE NOT EXISTS (SELECT 1 FROM candidate))
    ORDER BY sequence
  `

const restore = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  data: Checkpoint,
  archive: Archive,
  textAllowance: TextAllowance,
) {
  const { revision, schema, cut, count } = data

  const saved = yield* sql<SavedRow>`
    WITH current AS (
      SELECT thread_id FROM thread_history_revisions
      WHERE thread_id = ${id} AND revision = ${revision}
        AND (SELECT schema_version FROM pragma_schema_version) = ${schema}
    )
    SELECT sequence, recorded_at AS recordedAt, payload, output_zstd
    FROM json_each(${JSON.stringify(data.earlier)}) AS keys
    CROSS JOIN thread_events AS e
    WHERE e.thread_id = (SELECT thread_id FROM current) AND e.sequence = keys.value
    UNION ALL
    SELECT sequence, recorded_at AS recordedAt, payload, output_zstd
    FROM thread_events
    WHERE thread_id = (SELECT thread_id FROM current) AND sequence >= ${cut.firstKept}
    ORDER BY sequence
  `

  const rows = activeRows(saved)

  if (rows[count - 1]?.sequence !== data.through) {
    return undefined
  }

  const history = yield* readHistoryRows(rows, 0, textAllowance(rows))
  const { events, characters } = history

  if (
    !events.some(
      (event) =>
        event._tag === 'HistoryCompacted' &&
        event.sequence === cut.sequence &&
        event.firstKept === cut.firstKept,
    ) ||
    reopensArchive(archive, events.slice(count))
  ) {
    return undefined
  }

  followHistory(undefined, events)

  return {
    schema,
    revision,
    ...history,
    archive,
    characters: characters + identifierCharacters(archive),
  }
})

export const makeRunCheckpoints = (reader: SqlClient.SqlClient, textAllowance: TextAllowance) => {
  const handled = new WeakSet<Archive>()
  const inFlight = new WeakSet<Archive>()

  const load = Effect.fnUntraced(function* (
    id: ThreadId,
    schema: number,
    run: RunRead,
    row: Candidate,
  ) {
    if (!row.payload || row.checksum !== checksum(id, row.payload)) {
      return undefined
    }

    const data = Option.getOrUndefined(decode(row.payload))

    if (!data || schema !== data.schema) {
      return undefined
    }

    const archive = archiveOf(data)

    if (needsFullHistory(archive, run)) {
      return undefined
    }

    const history = yield* restore(reader, id, data, archive, textAllowance)

    if (history) {
      handled.add(archive)
    }

    return history
  })

  const pending = (archive: Archive | undefined): archive is Archive =>
    archive !== undefined && !handled.has(archive) && !inFlight.has(archive)

  const write = (writer: SqlClient.SqlClient, id: ThreadId, entry: CachedHistory | undefined) =>
    Effect.uninterruptibleMask((allow) => {
      if (!entry || !pending(entry.archive)) {
        return Effect.void
      }

      const { archive } = entry

      inFlight.add(archive)

      return allow(save(writer, id, entry, archive)).pipe(
        Effect.provideService(WriterOperation, 'Checkpoint'),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            inFlight.delete(archive)

            if (Exit.isSuccess(exit) && exit.value) {
              handled.add(archive)
            }
          }),
        ),
        Effect.ignore,
      )
    })

  const startWriter = Effect.fnUntraced(function* (
    writer: SqlClient.SqlClient,
    peek: (id: ThreadId) => CachedHistory | undefined,
  ) {
    const queue = yield* Queue.dropping<ThreadId, Cause.Done>(64)
    const queued = new Set<ThreadId>()

    const worker = yield* Queue.take(queue).pipe(
      Effect.flatMap((id) => {
        queued.delete(id)

        return write(writer, id, peek(id))
      }),
      Effect.forever,
      Effect.ignore,
      Effect.forkScoped,
    )

    yield* Effect.addFinalizer(() => Queue.end(queue).pipe(Effect.andThen(Fiber.join(worker))))

    return (id: ThreadId) => {
      if (!queued.has(id) && pending(peek(id)?.archive) && Queue.offerUnsafe(queue, id)) {
        queued.add(id)
      }
    }
  })

  return {
    read: (id: ThreadId, schema: number, run: RunRead, row: Candidate) =>
      load(id, schema, run, row).pipe(Effect.catch(() => Effect.succeed(undefined))),
    write,
    startWriter,
  }
}
