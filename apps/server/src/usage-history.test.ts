import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { Effect, FileSystem } from 'effect'
import { SqlClient } from 'effect/sql'

import { readUsageReport, refreshUsageIndex } from './usage-history.ts'
import { makeUsageIndex } from './usage-index.ts'
import { priceTable } from './usage-prices.ts'
import { claudeTranscript } from './usage-transcripts.ts'

const start = Date.UTC(2026, 11, 20)
const hour = 3_600_000
const request = { starts: [start, start + 24 * hour] as const, end: start + 48 * hour }

const claudeLine = (message: string, at: number, output: number, cwd = '/work/app/packages/api') =>
  `${JSON.stringify({
    type: 'assistant',
    timestamp: new Date(at).toISOString(),
    sessionId: 'outside',
    requestId: 'request',
    cwd,
    message: {
      id: message,
      model: 'claude-opus-5-6',
      usage: { input_tokens: 10, output_tokens: output },
    },
  })}\n`

const response = (responseId: string, input: number) =>
  JSON.stringify({
    _tag: 'ResponseEnded',
    runId: 'run',
    responseId,
    model: 'gpt-6.2-sol',
    usage: { input, output: 1, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 1,
  })

const world = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped()
  const database = join(home, 'threads.sqlite')
  const folder = join(home, '.claude', 'projects', 'app')
  const transcript = join(folder, 'session.jsonl')

  const events = (rows: ReadonlyArray<readonly [sequence: number, payload: string]>) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      yield* sql`CREATE TABLE IF NOT EXISTS threads (id TEXT, cwd TEXT, project TEXT, speed TEXT)`

      yield* sql`
        CREATE TABLE IF NOT EXISTS thread_events (
          thread_id TEXT, sequence INTEGER, recorded_at INTEGER, payload TEXT
        )
      `

      yield* sql`
        INSERT INTO threads SELECT 'thread', '/work/app', '/work/app', 'fast'
        WHERE NOT EXISTS (SELECT 1 FROM threads)
      `

      for (const [sequence, payload] of rows) {
        yield* sql`
          INSERT INTO thread_events VALUES ('thread', ${sequence}, ${start + hour}, ${payload})
        `
      }
    }).pipe(Effect.provide(SqliteClient.layer({ filename: database })))

  yield* fs.makeDirectory(folder, { recursive: true })

  const index = yield* makeUsageIndex(`${database}.usage`)

  const folders = [
    { folder: join(home, '.claude', 'projects'), provider: 'Claude', format: claudeTranscript },
  ] as const

  const refresh = refreshUsageIndex(index, { database, folders })

  return { fs, transcript, events, index, refresh }
})

test('counts Harness responses and outside transcripts once across repeated refreshes', async () => {
  const report = await Effect.gen(function* () {
    const { fs, transcript, events, index, refresh } = yield* world

    yield* events([
      [1, '{"_tag":"RunEnded","runId":"run"}'],
      [2, response('first', 100)],
    ])

    const partial = claudeLine('second', start + 25 * hour, 7)

    yield* fs.writeFileString(
      transcript,
      claudeLine('message', start + hour, 1) +
        claudeLine('message', start + hour, 5) +
        partial.slice(0, 40),
    )

    yield* refresh

    yield* fs.writeFileString(transcript, partial.slice(40), { flag: 'a' })

    yield* events([[3, response('later', 20)]])

    yield* refresh

    yield* refresh

    return yield* readUsageReport(index, request)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  const outside = {
    source: 'Outside',
    provider: 'Claude',
    model: 'claude-opus-5-6',
    project: '/work/app',
    responses: 1,
  } as const

  const none = { cacheRead: 0, cacheWrite: 0 }

  expect(report.entries).toHaveLength(3)

  expect(report.entries).toEqual(
    expect.arrayContaining([
      {
        slot: 0,
        source: 'Harness',
        provider: 'Codex',
        model: 'gpt-6.2-sol',
        project: '/work/app',
        responses: 2,
        tokens: { input: 120, output: 2, ...none },
      },
      { ...outside, slot: 0, tokens: { input: 10, output: 5, ...none } },
      { ...outside, slot: 1, tokens: { input: 10, output: 7, ...none } },
    ]),
  )

  expect(report.sessions).toEqual([
    { source: 'Harness', count: 1, providers: ['Codex'] },
    { source: 'Outside', count: 1, providers: ['Claude'] },
  ])
})

test('prices a long prompt at its own tier and the speed of its thread', async () => {
  const prices = priceTable({
    'gpt-6.2-sol': {
      litellm_provider: 'openai',
      input_cost_per_token: 1,
      output_cost_per_token: 10,
      input_cost_per_token_priority: 2,
      output_cost_per_token_priority: 20,
      input_cost_per_token_above_1k_tokens: 3,
      output_cost_per_token_above_1k_tokens: 30,
      input_cost_per_token_above_1k_tokens_priority: 6,
      output_cost_per_token_above_1k_tokens_priority: 60,
    },
    'azure/gpt-6.2-sol': {
      litellm_provider: 'azure',
      input_cost_per_token: 99,
      output_cost_per_token: 99,
    },
  })

  const report = await Effect.gen(function* () {
    const { events, index, refresh } = yield* world

    yield* events([
      [1, response('short', 1000)],
      [2, response('long', 1001)],
    ])

    yield* refresh

    yield* index.savePrices(start, prices)

    return yield* readUsageReport(index, request)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(report.pricedAt).toBe(start)

  expect(report.entries.map(({ cost }) => cost)).toEqual([
    { input: 1000 * 2 + 1001 * 6, output: 20 + 60, cacheRead: 0, cacheWrite: 0 },
  ])
})
