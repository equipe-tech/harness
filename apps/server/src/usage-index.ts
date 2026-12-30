import { SqliteClient } from '@effect/sql-sqlite-bun'
import type { ProviderName } from '@harness/contracts/provider-account'
import type { UsageSource } from '@harness/contracts/usage-report'
import { Context, Effect, FileSystem, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import type { Statement } from 'effect/sql'

import { claimPrivateFile } from './private-file.ts'
import { PriceTable } from './usage-prices.ts'
import { newTranscript, TranscriptState } from './usage-transcripts.ts'
import type { UsageRecord } from './usage-transcripts.ts'

const version = 4

const install = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS usage_guidance (
      id TEXT PRIMARY KEY NOT NULL, tokens REAL NOT NULL
    ) WITHOUT ROWID
  `

  const [current] = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`

  if (current?.user_version === version) {
    return
  }

  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const table of ['usage_responses', 'usage_files', 'usage_threads', 'usage_prices']) {
        yield* sql`DROP TABLE IF EXISTS ${sql(table)}`
      }

      yield* sql`
        CREATE TABLE usage_responses (
          id TEXT PRIMARY KEY NOT NULL,
          source TEXT NOT NULL,
          provider TEXT NOT NULL,
          session TEXT NOT NULL,
          project TEXT NOT NULL,
          model TEXT NOT NULL,
          speed TEXT NOT NULL,
          at INTEGER NOT NULL,
          input INTEGER NOT NULL,
          output INTEGER NOT NULL,
          cache_read INTEGER NOT NULL,
          cache_write INTEGER NOT NULL,
          cache_write_hour INTEGER NOT NULL
        ) WITHOUT ROWID
      `

      yield* sql`CREATE INDEX usage_responses_at ON usage_responses (at)`

      yield* sql`
        CREATE TABLE usage_files (
          path TEXT PRIMARY KEY NOT NULL,
          offset INTEGER NOT NULL,
          prefix TEXT NOT NULL,
          changed TEXT NOT NULL,
          state TEXT NOT NULL
        ) WITHOUT ROWID
      `

      yield* sql`
        CREATE TABLE usage_threads (id TEXT PRIMARY KEY NOT NULL, sequence INTEGER NOT NULL) WITHOUT ROWID
      `

      yield* sql`
        CREATE TABLE usage_prices (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          fetched_at INTEGER NOT NULL,
          prices TEXT NOT NULL
        )
      `

      yield* sql`PRAGMA user_version = ${sql.literal(String(version))}`
    }),
  )
})

const StoredPrices = Schema.fromJsonString(PriceTable)
const decodePrices = Schema.decodeUnknownOption(StoredPrices)
const encodePrices = Schema.encodeSync(StoredPrices)

const StoredState = Schema.fromJsonString(TranscriptState)
const decodeState = Schema.decodeUnknownOption(StoredState)
const encodeState = Schema.encodeSync(StoredState)

type UsageOrigin = { readonly source: UsageSource; readonly provider: ProviderName }

export type OriginalRecord = UsageRecord & UsageOrigin & { readonly guidance?: number }

export type UsageScope = {
  readonly start: number
  readonly sessions?: ReadonlyArray<string>
}

export type UsageGroup = UsageOrigin &
  Omit<UsageRecord, 'id' | 'session' | 'at' | 'replaces'> & {
    readonly above: number
    readonly observer: number
    readonly responses: number
  }

export type FileProgress = {
  readonly offset: number
  readonly prefix: string
  readonly changed: string
  readonly state: TranscriptState
}

export const unreadFile: FileProgress = {
  offset: 0,
  prefix: '',
  changed: '',
  state: newTranscript,
}

const claimFiles = Effect.fnUntraced(function* (filename: string) {
  const fs = yield* FileSystem.FileSystem

  yield* claimPrivateFile(filename)

  for (const suffix of ['-wal', '-shm', '-journal']) {
    const companion = yield* Effect.option(fs.lstat(filename + suffix))

    if (Option.isSome(companion)) {
      yield* claimPrivateFile(filename + suffix)
    }
  }
})

export const makeUsageIndex = Effect.fnUntraced(function* (filename: string) {
  yield* claimFiles(filename)

  const sql = Context.get(yield* Layer.build(SqliteClient.layer({ filename })), SqlClient.SqlClient)

  yield* install(sql)

  const insert = (records: ReadonlyArray<OriginalRecord>) => sql`
    INSERT INTO usage_responses (
      id, source, provider, session, project, model, speed, at,
      input, output, cache_read, cache_write, cache_write_hour
    )
    SELECT value ->> 'id', value ->> 'source', value ->> 'provider', value ->> 'session',
      value ->> 'project', value ->> 'model', value ->> 'speed', value ->> 'at',
      value ->> 'input', value ->> 'output', value ->> 'cacheRead', value ->> 'cacheWrite',
      value ->> 'cacheWriteHour'
    FROM json_each(${JSON.stringify(records)})
    WHERE true
    ON CONFLICT (id) DO UPDATE SET
      input = MAX(input, excluded.input),
      output = MAX(output, excluded.output),
      cache_read = MAX(cache_read, excluded.cache_read),
      cache_write = MAX(cache_write, excluded.cache_write),
      cache_write_hour = MAX(cache_write_hour, excluded.cache_write_hour)
  `

  const save = <E, R>(
    records: ReadonlyArray<OriginalRecord>,
    progress: Effect.Effect<unknown, E, R>,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const replaced = records.flatMap(({ replaces }) => replaces ?? [])

        if (records.length > 0) {
          yield* insert(records)
        }

        const guided = records.filter(({ guidance }) => guidance)

        if (guided.length > 0) {
          yield* sql`
            INSERT OR REPLACE INTO usage_guidance (id, tokens)
            SELECT value ->> 'id', value ->> 'guidance' FROM json_each(${JSON.stringify(guided)})
          `
        }

        if (replaced.length > 0) {
          yield* sql`
            DELETE FROM usage_responses
            WHERE id IN (SELECT value FROM json_each(${JSON.stringify(replaced)}))
          `
        }

        yield* progress
      }),
    )

  const observed = sql`id GLOB 'observer:*'`

  const above = (thresholds: ReadonlyArray<number>) => sql`COALESCE((
    SELECT MAX(value) FROM json_each(${JSON.stringify(thresholds)})
    WHERE value < input + cache_read + cache_write
  ), 0)`

  const within = ({ start, sessions }: UsageScope) =>
    sessions === undefined
      ? sql`source = 'Harness' AND at >= ${start}`
      : sql`source = 'Harness' AND at >= ${start}
          AND session IN (SELECT value FROM json_each(${JSON.stringify(sessions)}))`

  const grouped = (condition: Statement.Fragment, thresholds: ReadonlyArray<number>) =>
    sql<UsageGroup>`
      SELECT source, provider, model, speed, project, ${observed} AS observer,
        ${above(thresholds)} AS above,
        COUNT(*) AS responses,
        SUM(input) AS input,
        SUM(output) AS output,
        SUM(cache_read) AS "cacheRead",
        SUM(cache_write) AS "cacheWrite",
        SUM(cache_write_hour) AS "cacheWriteHour"
      FROM usage_responses
      WHERE ${condition}
      GROUP BY source, provider, model, speed, project, observer, above
    `

  return {
    snapshot: sql.withTransaction,
    files: Effect.map(
      sql<Omit<FileProgress, 'state'> & { readonly path: string; readonly state: string }>`
        SELECT path, offset, prefix, changed, state FROM usage_files
      `,
      (rows) =>
        new Map(
          rows.map(({ path, state, ...place }): [string, FileProgress] => [
            path,
            Option.match(decodeState(state), {
              onNone: () => unreadFile,
              onSome: (saved) => ({ ...place, state: saved }),
            }),
          ]),
        ),
    ),
    saveFile: (
      path: string,
      { offset, prefix, changed, state }: FileProgress,
      records: ReadonlyArray<OriginalRecord>,
    ) =>
      save(
        records,
        sql`
          INSERT INTO usage_files (path, offset, prefix, changed, state)
          VALUES (${path}, ${offset}, ${prefix}, ${changed}, ${encodeState(state)})
          ON CONFLICT (path) DO UPDATE SET offset = excluded.offset, prefix = excluded.prefix,
            changed = excluded.changed, state = excluded.state
        `,
      ),
    threads: Effect.map(
      sql<{ readonly id: string; readonly sequence: number }>`
        SELECT id, sequence FROM usage_threads
      `,
      (rows) => new Map(rows.map(({ id, sequence }) => [id, sequence])),
    ),
    saveThread: (id: string, sequence: number, records: ReadonlyArray<OriginalRecord>) =>
      save(
        records,
        sql`
          INSERT INTO usage_threads (id, sequence) VALUES (${id}, ${sequence})
          ON CONFLICT (id) DO UPDATE SET sequence = excluded.sequence
        `,
      ),
    prices: Effect.map(
      sql<{ readonly fetchedAt: number; readonly prices: string }>`
        SELECT fetched_at AS fetchedAt, prices FROM usage_prices
      `,
      ([row]) =>
        row === undefined
          ? undefined
          : Option.getOrUndefined(
              Option.map(decodePrices(row.prices), (prices) => ({
                fetchedAt: row.fetchedAt,
                prices,
              })),
            ),
    ),
    savePrices: (fetchedAt: number, prices: PriceTable) => sql`
      INSERT INTO usage_prices (id, fetched_at, prices)
      VALUES (1, ${fetchedAt}, ${encodePrices(prices)})
      ON CONFLICT (id) DO UPDATE SET fetched_at = excluded.fetched_at, prices = excluded.prices
    `,
    harnessProjects: Effect.map(
      sql<{ readonly project: string }>`
        SELECT DISTINCT project FROM usage_responses WHERE source = 'Harness'
      `,
      (rows) => rows.map(({ project }) => project),
    ),
    groups: (start: number, end: number, thresholds: ReadonlyArray<number>) =>
      grouped(sql`at >= ${start} AND at < ${end}`, thresholds),
    harnessGroups: (scope: UsageScope, thresholds: ReadonlyArray<number>) =>
      grouped(within(scope), thresholds),
    observerGroups: (scope: UsageScope, thresholds: ReadonlyArray<number>) =>
      grouped(sql`${within(scope)} AND ${observed}`, thresholds),
    guidedSince: (sessions?: ReadonlyArray<string>) =>
      Effect.map(
        sql<{ readonly since: number | null }>`
          SELECT MIN(at) AS since FROM usage_responses JOIN usage_guidance USING (id)
          WHERE ${within({ start: 0, ...(sessions && { sessions }) })}
        `,
        ([row]) => row?.since ?? null,
      ),
    guidanceGroups: (scope: UsageScope, thresholds: ReadonlyArray<number>) => sql<UsageGroup>`
      SELECT source, provider, model, speed, project, 0 AS observer,
        ${above(thresholds)} AS above,
        COUNT(*) AS responses,
        SUM(input * part) AS input,
        0 AS output,
        SUM(cache_read * part) AS "cacheRead",
        SUM(cache_write * part) AS "cacheWrite",
        SUM(cache_write_hour * part) AS "cacheWriteHour"
      FROM (
        SELECT r.*, MIN(1.0, g.tokens / (r.input + r.cache_read + r.cache_write)) AS part
        FROM usage_responses r JOIN usage_guidance g ON g.id = r.id
        WHERE r.input + r.cache_read + r.cache_write > 0
      )
      WHERE ${within(scope)}
      GROUP BY source, provider, model, speed, project, above
    `,
    sessions: (start: number, end: number) => sql<{
      readonly source: UsageSource
      readonly claude: number
      readonly codex: number
      readonly count: number
    }>`
      SELECT source, claude, codex, COUNT(*) AS count
      FROM (
        SELECT source, session,
          MAX(provider = 'Claude') AS claude,
          MAX(provider = 'Codex') AS codex
        FROM usage_responses
        WHERE at >= ${start} AND at < ${end} AND NOT ${observed}
        GROUP BY source, session
      )
      GROUP BY source, claude, codex
    `,
  }
})

export type UsageIndex = Effect.Success<ReturnType<typeof makeUsageIndex>>
