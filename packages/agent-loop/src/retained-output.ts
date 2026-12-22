import { BunFileSystem } from '@effect/platform-bun'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { callKey } from './cell-collection.ts'
import { recallResults } from './recall-records.ts'
import { readLegacyOutput } from './tool-output.ts'
import { ToolFailure } from './tool-registry.ts'

export type RetainedOutput = { readonly bytes: Uint8Array; readonly partial: boolean }

const textOf = (outcome: ToolOutcome) => {
  if (outcome._tag === 'Failed') {
    return outcome.message
  }

  return outcome._tag === 'Completed' && typeof outcome.content === 'string'
    ? outcome.content
    : undefined
}

export const captureOutput = () => {
  let saved: { preview: string; output: RetainedOutput } | undefined

  return {
    retain: (preview: string, output: RetainedOutput) => {
      saved = { preview, output }
    },
    forOutcome: (outcome: ToolOutcome) => {
      const result = saved

      saved = undefined

      return result?.preview === textOf(outcome) ? result?.output : undefined
    },
  }
}

const digest = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

const compress = Option.liftThrowable((bytes: Uint8Array) =>
  Bun.zstdCompressSync(bytes, { level: 1 }),
)

const checksum = (bytes: Uint8Array, key: string, size: number) =>
  Bun.hash.xxHash32(bytes, Bun.hash.xxHash32(`${key}:${size}`))

const receipt = (event: Extract<ThreadEventData, { _tag: 'ToolCallFinished' }>) =>
  Bun.hash
    .xxHash64(JSON.stringify([event.runId, event.toolCallId, textOf(event.outcome)]))
    .toString(16)

export const packOutput = (event: ThreadEventData | undefined, output?: RetainedOutput) => {
  if (!output) {
    return undefined
  }

  if (event?._tag !== 'ToolCallFinished' || event.nested || textOf(event.outcome) === undefined) {
    throw new Error('Retained output requires a top-level text result.')
  }

  const { bytes, partial } = output
  const key = digest(bytes)
  const compressed = Option.getOrUndefined(compress(bytes))
  const size = bytes.byteLength
  const body = compressed && compressed.byteLength < size ? compressed : bytes

  return {
    key,
    size,
    body,
    checksum: checksum(body, key, size),
    receipt: receipt(event),
    partial: Number(partial),
  }
}

export const insertOutput = `INSERT INTO thread_tool_outputs
  (thread_id, digest, size, body, checksum) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(thread_id, digest) DO NOTHING`

export const linkOutput = `INSERT INTO thread_output_refs
  (thread_id, sequence, digest, receipt, partial) VALUES (?, ?, ?, ?, ?)`

export const saveOutput = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  last: ThreadEvent,
  output: RetainedOutput,
) {
  const packed = packOutput(last, output)

  if (packed) {
    const { key, size, body, checksum, receipt, partial } = packed

    yield* sql.unsafe(insertOutput, [id, key, size, body, checksum])

    yield* sql.unsafe(linkOutput, [id, last.sequence, key, receipt, partial])
  }
})

const release = `DELETE FROM thread_output_refs
        WHERE thread_id = OLD.thread_id AND sequence = OLD.sequence;`

export const installRetainedOutputs = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`CREATE TABLE IF NOT EXISTS thread_tool_outputs (
    thread_id TEXT NOT NULL, digest TEXT NOT NULL, size INTEGER NOT NULL,
    body BLOB NOT NULL, checksum INTEGER NOT NULL, PRIMARY KEY(thread_id, digest)
  ) WITHOUT ROWID`

  yield* sql`CREATE TABLE IF NOT EXISTS thread_output_refs (
    thread_id TEXT NOT NULL, sequence INTEGER NOT NULL, digest TEXT NOT NULL,
    receipt TEXT NOT NULL, partial INTEGER NOT NULL, PRIMARY KEY(thread_id, sequence)
  ) WITHOUT ROWID`

  yield* sql`CREATE INDEX IF NOT EXISTS thread_output_digest ON thread_output_refs(thread_id, digest)`

  yield* sql`CREATE TRIGGER IF NOT EXISTS release_thread_output AFTER DELETE ON thread_output_refs
    BEGIN
      DELETE FROM thread_tool_outputs WHERE thread_id = OLD.thread_id AND digest = OLD.digest
        AND NOT EXISTS (SELECT 1 FROM thread_output_refs WHERE thread_id = OLD.thread_id AND digest = OLD.digest);
    END`

  yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS forget_thread_output AFTER DELETE ON thread_events
    BEGIN ${release} END`)

  yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS replace_thread_output
    AFTER UPDATE OF thread_id, sequence, payload, output_zstd ON thread_events
    WHEN OLD.thread_id <> NEW.thread_id OR OLD.sequence <> NEW.sequence OR OLD.payload <> NEW.payload
      OR OLD.output_zstd IS NOT NEW.output_zstd
    BEGIN ${release} END`)
})

export const retainedOutputsReady = (sql: SqlClient.SqlClient) =>
  sql`SELECT name FROM sqlite_schema WHERE name IN (
    'thread_tool_outputs', 'thread_output_refs', 'thread_output_digest',
    'release_thread_output', 'forget_thread_output', 'replace_thread_output'
  )`.pipe(Effect.map((rows) => rows.length === 6))

const Output = Schema.Struct({
  sequence: Schema.Natural,
  receipt: Schema.String,
  digest: Schema.String,
  partial: Schema.Literals([0, 1]),
  size: Schema.Natural,
  body: Schema.Uint8Array,
  checksum: Schema.Natural,
})

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const unpack = Option.liftThrowable((row: typeof Output.Type) => {
  if (row.checksum !== checksum(row.body, row.digest, row.size)) {
    throw new Error('Invalid output frame.')
  }

  const bytes = row.body.byteLength === row.size ? row.body : Bun.zstdDecompressSync(row.body)

  if (bytes.byteLength !== row.size || digest(bytes) !== row.digest) {
    throw new Error('Invalid output digest.')
  }

  const body = utf8.decode(bytes)

  return row.partial ? body + '\n[Output clipped before retention.]' : body
})

const isPreview = (event: ThreadEvent) =>
  event._tag === 'ToolCallFinished' &&
  !event.nested &&
  textOf(event.outcome)?.includes('[Output truncated.')

const expand = (event: ThreadEvent, content: string | undefined) => {
  if (event._tag !== 'ToolCallFinished' || content === undefined) {
    return event
  }

  const outcome: ToolOutcome =
    event.outcome._tag === 'Completed'
      ? { _tag: 'Completed', content }
      : { _tag: 'Failed', message: content }

  return { ...event, outcome }
}

const expandRetained = (
  event: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>,
  output: typeof Output.Type | undefined,
) =>
  output && receipt(event) === output.receipt
    ? expand(event, Option.getOrUndefined(unpack(output)))
    : event

const legacy = (filename: string, threadId: ThreadId, event: ThreadEvent, remaining: number) => {
  const text = event._tag === 'ToolCallFinished' ? textOf(event.outcome) : undefined

  if (!text || event._tag !== 'ToolCallFinished' || !text.includes(' output: ')) {
    return Effect.succeed(undefined)
  }

  return readLegacyOutput(
    filename,
    { threadId, runId: event.runId, toolCallId: event.toolCallId },
    text,
    remaining,
  ).pipe(Effect.provide(BunFileSystem.layer))
}

const expandOutputs = Effect.fnUntraced(function* (
  events: ReadonlyArray<ThreadEvent>,
  selected: ReadonlySet<number>,
  outputs: ReadonlyMap<number, typeof Output.Type | undefined>,
  id: ThreadId,
  filename: string | undefined,
  limit: number,
) {
  const result = events.slice()

  let remaining =
    limit - Array.from(outputs.values()).reduce((sum, row) => sum + (row?.size ?? 0), 0)

  for (const [index, event] of events.entries()) {
    if (event._tag !== 'ToolCallFinished' || !selected.has(event.sequence)) {
      continue
    }

    if (outputs.has(event.sequence)) {
      result[index] = expandRetained(event, outputs.get(event.sequence))
    } else if (filename && remaining > 0) {
      const retained = yield* legacy(filename, id, event, remaining)

      if (retained) {
        remaining -= retained.size

        result[index] = expand(
          event,
          retained.partial ? retained.full + '\n[Output clipped before retention.]' : retained.full,
        )
      }
    }
  }

  return result
})

const decode = Schema.decodeUnknownOption(Output)
const readLimit = 32 * 1024 * 1024

const previewSequences = (
  events: ReadonlyArray<ThreadEvent>,
  from = 1,
  through = Number.MAX_SAFE_INTEGER,
) => {
  const hidden = recallResults(events)

  return events.flatMap((event) =>
    event._tag === 'ToolCallFinished' &&
    event.sequence >= from &&
    event.sequence <= through &&
    isPreview(event) &&
    !hidden.has(callKey(event.runId, event.toolCallId))
      ? [event.sequence]
      : [],
  )
}

const loadRetainedOutputs = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  from?: number,
  through?: number,
  filename?: string,
  limit: number = readLimit,
) {
  const sequences = previewSequences(events, from, through)

  if (sequences.length === 0) {
    return events
  }

  const rows = yield* sql<{ readonly sequence: number | null }>`WITH selected AS MATERIALIZED (
    SELECT sequence, digest, partial, receipt FROM thread_output_refs
    WHERE thread_id = ${id} AND sequence IN (SELECT value FROM json_each(${JSON.stringify(sequences)}))
  ), cost AS (
    SELECT SUM(b.size) AS bytes FROM selected s JOIN thread_tool_outputs b
      ON b.thread_id = ${id} AND b.digest = s.digest
  )
  SELECT s.*, b.size, b.body, b.checksum FROM cost
    LEFT JOIN selected s ON cost.bytes <= ${limit}
    LEFT JOIN thread_tool_outputs b ON b.thread_id = ${id} AND b.digest = s.digest
    WHERE cost.bytes IS NOT NULL`

  if (rows[0]?.sequence === null) {
    return yield* new ToolFailure({
      message: 'Retained output exceeds the read budget. Narrow from or through.',
    })
  }

  const outputs = new Map(
    rows.flatMap((row) =>
      row.sequence === null ? [] : [[row.sequence, Option.getOrUndefined(decode(row))] as const],
    ),
  )

  return yield* expandOutputs(events, new Set(sequences), outputs, id, filename, limit)
})

export const loadEvidence = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  from?: number,
  through?: number,
  filename?: string,
  limit: number = readLimit,
) {
  const sequences = previewSequences(events, from, through)

  const [fit] = yield* sql<{ readonly first: number }>`
    SELECT COALESCE(MAX(sequence) + 1, ${from ?? 1}) AS first FROM (
      SELECT r.sequence, SUM(b.size) OVER (ORDER BY r.sequence DESC) AS bytes
      FROM thread_output_refs r JOIN thread_tool_outputs b
        ON b.thread_id = r.thread_id AND b.digest = r.digest
      WHERE r.thread_id = ${id}
        AND r.sequence IN (SELECT value FROM json_each(${JSON.stringify(sequences)}))
    ) WHERE bytes > ${limit}`

  return yield* loadRetainedOutputs(sql, id, events, fit?.first, through, filename, limit)
})
