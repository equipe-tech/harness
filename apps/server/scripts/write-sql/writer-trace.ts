import { deserialize, serialize } from 'bun:jsc'
import { Database } from 'bun:sqlite'
import { basename, dirname, join } from 'node:path'

import { Effect, FileSystem, Predicate, Schema } from 'effect'

import type {
  AppendResult,
  AppendWrite,
} from '../../../../packages/agent-loop/src/database-protocol.ts'
import { traceDirectory } from './trace-directory.ts'

type Cell = NonNullable<AppendWrite['cell']>

type TraceCell =
  | Extract<Cell, { readonly _tag: 'Snapshot' }>
  | (Omit<Extract<Cell, { readonly _tag: 'Commit' }>, 'stop'> & { readonly stopped: boolean })

export type TraceWrite = Omit<AppendWrite, 'cell'> & { readonly cell?: TraceCell }

export const appendOutcome = (result: AppendResult) =>
  result._tag === 'Committed'
    ? { _tag: result._tag, receipts: result.receipts }
    : { _tag: result._tag }

type AppendStep = {
  readonly _tag: 'Append'
  readonly group: ReadonlyArray<TraceWrite>
  readonly outcomes: ReadonlyArray<ReturnType<typeof appendOutcome>>
}

export type StatementStep = {
  readonly _tag: 'Query' | 'Values'
  readonly text: string
  readonly params: ReadonlyArray<unknown>
  readonly safeIntegers: boolean
  readonly failed: boolean
}

export type TraceStep = AppendStep | StatementStep

const Manifest = Schema.Struct({
  version: Schema.Literal(2),
  id: Schema.String,
  bun: Schema.String,
  sqlite: Schema.String,
  arguments: Schema.Array(Schema.String),
  tables: Schema.Record(Schema.String, Schema.String),
})

const manifestJson = Schema.fromJsonString(Manifest)

export type WriterTrace = {
  readonly manifest: typeof Manifest.Type
  readonly start: Uint8Array
  readonly steps: ReadonlyArray<TraceStep>
}

const isStep = (step: unknown): step is TraceStep =>
  Predicate.isTagged(step, 'Append')
    ? 'group' in step && 'outcomes' in step
    : (Predicate.isTagged(step, 'Query') || Predicate.isTagged(step, 'Values')) && 'text' in step

const isTrace = (value: unknown): value is ReadonlyArray<TraceStep> =>
  Array.isArray(value) && value.every(isStep)

const traceId = (start: Uint8Array, steps: Uint8Array) =>
  new Bun.CryptoHasher('sha256').update(start).update(steps).digest('hex')

const writeTrace = (path: string, { start, steps, tables }: Capture) => {
  using db = new Database(path)

  const body = serialize(steps, { binaryType: 'nodebuffer' })

  const manifest = Schema.encodeSync(manifestJson)({
    version: 2,
    id: traceId(start, body),
    bun: Bun.version,
    sqlite: db.query<{ id: string }, []>('SELECT sqlite_source_id() AS id').get()?.id ?? '',
    arguments: Bun.argv.slice(2),
    tables,
  })

  db.transaction(() => {
    db.run(
      'CREATE TABLE writer_trace (manifest TEXT NOT NULL, start BLOB NOT NULL, steps BLOB NOT NULL)',
    )

    db.run('INSERT INTO writer_trace VALUES (?, ?, ?)', [manifest, start, body])
  })()
}

type Capture = Pick<WriterTrace, 'start' | 'steps'> & {
  readonly tables: Readonly<Record<string, string>>
}

export const publishStaged = Effect.fnUntraced(function* <E, R>(
  path: string,
  write: (staged: string) => Effect.Effect<boolean, E, R>,
) {
  const fs = yield* FileSystem.FileSystem

  const directory = yield* traceDirectory(dirname(path), '.writer-trace-')

  const staged = join(directory, 'trace.sqlite')
  const complete = yield* write(staged)

  if (complete) {
    yield* fs.chmod(staged, 0o600)

    yield* fs.link(staged, join(dirname(directory), basename(path)))
  }

  return complete
}, Effect.scoped)

export const saveTrace = (path: string, capture: Capture) =>
  publishStaged(path, (staged) =>
    Effect.sync(() => {
      writeTrace(staged, capture)

      return true
    }),
  )

export const loadTrace = (path: string): WriterTrace => {
  using db = new Database(path, { readonly: true })

  const row = db
    .query<{ manifest: string; start: Uint8Array; steps: Uint8Array }, []>(
      'SELECT manifest, start, steps FROM writer_trace',
    )
    .get()

  if (row === null) {
    throw new Error(`${path} holds no writer trace`)
  }

  const manifest = Schema.decodeSync(manifestJson)(row.manifest)
  const steps: unknown = deserialize(row.steps)

  if (manifest.id !== traceId(row.start, row.steps) || !isTrace(steps)) {
    throw new Error(`${path} is damaged`)
  }

  return { manifest, start: row.start, steps }
}

export const openImage = (image: Uint8Array) => {
  const copy = new Uint8Array(image)

  copy.fill(1, 18, 20)

  return Database.deserialize(copy)
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`

const typedColumn = (name: string) => {
  const column = quoted(name)

  return `typeof(${column}), CASE typeof(${column}) WHEN 'text' THEN CAST(${column} AS BLOB) ELSE ${column} END`
}

const valueText = (value: unknown) => {
  if (Predicate.isUint8Array(value)) {
    return Bun.CryptoHasher.hash('sha256', value, 'base64')
  }

  return Object.is(value, -0) ? '-0' : String(value)
}

const tableRows = (db: Database, name: string) => {
  const { columnNames } = db.prepare(`SELECT * FROM ${quoted(name)}`)

  const statement = db.prepare(
    `SELECT ${columnNames.map(typedColumn).join(', ')} FROM ${quoted(name)}`,
  )

  statement.safeIntegers(true)

  return statement.values().map((row) => JSON.stringify(row.map(valueText)))
}

export const tableDigests = (db: Database) => {
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
    )
    .all()

  return Object.fromEntries(
    tables.map(({ name }) => {
      const hash = new Bun.CryptoHasher('sha256')

      for (const row of tableRows(db, name).toSorted()) {
        hash.update(row).update('\n')
      }

      return [name, hash.digest('hex')]
    }),
  )
}
