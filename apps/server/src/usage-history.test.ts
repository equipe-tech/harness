import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { Effect, FileSystem, Layer } from 'effect'
import { HttpClient } from 'effect/http'
import { SqlClient } from 'effect/sql'

import { readUsageReport, refreshUsageIndex, UsageHistory } from './usage-history.ts'
import { makeUsageIndex } from './usage-index.ts'
import { priceTable, usageCost } from './usage-prices.ts'
import { claudeTranscript, codexTranscript } from './usage-transcripts.ts'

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

const response = (responseId: string, input: number, output = 1) =>
  JSON.stringify({
    _tag: 'ResponseEnded',
    runId: 'run',
    responseId,
    model: 'gpt-6.2-sol',
    usage: { input, output, cacheRead: 0, cacheWrite: 0 },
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
    { folder: join(home, '.codex'), provider: 'Codex', format: codexTranscript },
  ] as const

  yield* events([])

  const refresh = refreshUsageIndex(index, { database, folders })

  return { fs, home, database, folders, transcript, events, index, refresh }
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

test('leaves out the responses of an imported session', async () => {
  const report = await Effect.gen(function* () {
    const { events, index, refresh } = yield* world

    yield* events([[1, response('import:response', 0, 0)]])

    yield* refresh

    return yield* readUsageReport(index, request)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect([report.entries, report.sessions]).toEqual([[], []])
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

const codexLine = (type: string, payload: unknown, at = start + hour) =>
  `${JSON.stringify({ type, timestamp: new Date(at).toISOString(), payload })}
`

const codexCount = (
  at: number,
  last: readonly [input: number, cached: number, output: number],
  total: readonly [input: number, cached: number, output: number],
) => {
  const usage = ([input, cached, output]: typeof last) => ({
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
  })

  return codexLine(
    'event_msg',
    {
      type: 'token_count',
      info: { last_token_usage: usage(last), total_token_usage: usage(total) },
    },
    at,
  )
}

const codexStart = (session: string, cwd = '/work/app') =>
  codexLine('session_meta', { id: session, cwd }) +
  codexLine('turn_context', { model: 'gpt-6.2-sol' })

test('resumes a Codex transcript with its saved session and model after a restart', async () => {
  const report = await Effect.gen(function* () {
    const { fs, home, database, folders } = yield* world
    const transcript = join(home, '.codex', 'session.jsonl')

    const refreshed = Effect.gen(function* () {
      const index = yield* makeUsageIndex(join(home, 'restarted.usage'))

      yield* refreshUsageIndex(index, { database, folders })

      return yield* readUsageReport(index, request)
    }).pipe(Effect.scoped)

    yield* fs.makeDirectory(join(home, '.codex'))

    yield* fs.writeFileString(
      transcript,
      codexStart('session') + codexCount(start + hour, [100, 60, 8], [100, 60, 8]),
    )

    yield* refreshed

    yield* fs.writeFileString(transcript, codexCount(start + 2 * hour, [50, 0, 4], [150, 60, 12]), {
      flag: 'a',
    })

    return yield* refreshed
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(report.entries).toEqual([
    {
      slot: 0,
      source: 'Outside',
      provider: 'Codex',
      model: 'gpt-6.2-sol',
      project: '/work/app',
      responses: 2,
      tokens: { input: 90, cacheRead: 60, cacheWrite: 0, output: 12 },
    },
  ])

  expect(report.sessions).toEqual([{ source: 'Outside', count: 1, providers: ['Codex'] }])
})

test('reads a replaced transcript from its beginning, also at the same size and modification time', async () => {
  const report = await Effect.gen(function* () {
    const { fs, transcript, index, refresh } = yield* world

    yield* fs.writeFileString(transcript, claudeLine('first', start + hour, 1))

    yield* fs.utimes(transcript, new Date(start), new Date(start))

    yield* refresh

    yield* fs.writeFileString(transcript, claudeLine('other', start + hour, 2))

    yield* fs.utimes(transcript, new Date(start), new Date(start))

    yield* refresh

    yield* fs.writeFileString(
      transcript,
      claudeLine('third', start + hour, 3) + claudeLine('final', start + hour, 4),
    )

    yield* refresh

    return yield* readUsageReport(index, request)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(report.entries.map(({ responses, tokens }) => [responses, tokens.output])).toEqual([
    [4, 10],
  ])
})

test('reads a transcript again when only its earlier lines changed', async () => {
  const report = await Effect.gen(function* () {
    const { fs, transcript, index, refresh } = yield* world

    const unchanged = `${JSON.stringify({ type: 'user', text: 'x'.repeat(5000) })}
`

    yield* fs.writeFileString(transcript, claudeLine('first', start + hour, 1) + unchanged)

    yield* refresh

    yield* fs.writeFileString(transcript, claudeLine('other', start + hour, 2) + unchanged)

    yield* refresh

    return yield* readUsageReport(index, request)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(report.entries.map(({ responses, tokens }) => [responses, tokens.output])).toEqual([
    [2, 3],
  ])
})

test('moves past an oversized transcript line before it ends and reads the lines after it', async () => {
  const { passed, report } = await Effect.gen(function* () {
    const { fs, transcript, index, refresh } = yield* world
    const size = 21 * 1024 * 1024

    yield* fs.writeFileString(transcript, `{"usage":"${'x'.repeat(size)}`)

    yield* refresh

    const offset = (yield* index.files).get(transcript)?.offset ?? 0

    yield* fs.writeFileString(
      transcript,
      `"}
${claudeLine('after', start + hour, 3)}`,
      {
        flag: 'a',
      },
    )

    yield* refresh

    return { passed: offset > size / 2, report: yield* readUsageReport(index, request) }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(passed).toBe(true)

  expect(report.entries.map(({ tokens }) => tokens.output)).toEqual([3])
})

test('keeps the known cost of a model when some of its prompts have no price', async () => {
  const prices = priceTable({
    'gpt-6.2-sol': {
      litellm_provider: 'openai',
      input_cost_per_token_above_1k_tokens: 3,
      output_cost_per_token_above_1k_tokens: 30,
    },
  })

  const report = await Effect.gen(function* () {
    const { fs, home, events, index, refresh } = yield* world
    const folder = join(home, '.codex')

    yield* events([[1, response('harness', 1001)]])

    yield* fs.makeDirectory(folder)

    yield* fs.writeFileString(
      join(folder, 'long.jsonl'),
      codexStart('long') + codexCount(start + hour, [1001, 0, 1], [1001, 0, 1]),
    )

    yield* fs.writeFileString(
      join(folder, 'short.jsonl'),
      codexStart('short', '/work/app/web') + codexCount(start + hour, [1000, 0, 1], [1000, 0, 1]),
    )

    yield* refresh

    yield* index.savePrices(start, prices)

    return yield* readUsageReport(index, request)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  const outside = report.entries.filter(({ source }) => source === 'Outside')

  expect(outside.map(({ cost, partialCost }) => ({ cost, partialCost }))).toEqual([
    { cost: { input: 3003, output: 30, cacheRead: 0, cacheWrite: 0 }, partialCost: true },
  ])
})

test('leaves a model named like an object property without a price', () => {
  const usage = {
    speed: 'standard',
    above: 0,
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWriteHour: 0,
  }

  expect(usageCost(priceTable({}), { ...usage, model: 'constructor' })).toBeUndefined()
})

test('shows local tokens while the price download hangs', async () => {
  const report = await Effect.gen(function* () {
    const { fs, database, folders, transcript } = yield* world

    yield* fs.writeFileString(transcript, claudeLine('message', start + hour, 5))

    const stalled = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.never),
    )

    return yield* UsageHistory.use((history) => history.report(request)).pipe(
      Effect.provide(
        UsageHistory.layer({ database, folders }).pipe(Layer.provide([stalled, BunServices.layer])),
      ),
    )
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(report.entries.map(({ tokens }) => tokens.output)).toEqual([5])

  expect(report.indexing).toEqual({ done: 1, total: 1 })
})

const opened = (path: string) =>
  makeUsageIndex(path).pipe(
    Effect.scoped,
    Effect.match({ onFailure: ({ _tag }) => _tag, onSuccess: () => 'Opened' }),
  )

test('refuses an index that another user can read or that is a link', async () => {
  const outcomes = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped()
    const readable = join(home, 'readable')
    const linked = join(home, 'linked')
    const created = join(home, 'created')

    yield* fs.writeFileString(readable, '')

    yield* fs.chmod(readable, 0o644)

    yield* fs.symlink(created, linked)

    const results = [yield* opened(created), yield* opened(readable), yield* opened(linked)]
    const { mode } = yield* fs.stat(created)

    return { results, mode: mode & 0o777 }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(outcomes).toEqual({
    results: ['Opened', 'UntrustedServerFile', 'UntrustedServerFile'],
    mode: 0o600,
  })
})
