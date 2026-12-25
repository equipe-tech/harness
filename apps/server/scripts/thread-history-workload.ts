import { Database } from 'bun:sqlite'

import { ThreadEventData } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import type { StoredPayload } from '../../../packages/agent-loop/src/stored-tool-output.ts'

const decodeEvent = Schema.decodeUnknownSync(ThreadEventData)

const vocabulary =
  'the loop reads each thread history before a model request while tools write results and the server keeps decoded events for active threads'.split(
    ' ',
  )

const prose = (length: number, seed: number) => {
  const words: Array<string> = []
  let size = 0
  let index = seed

  while (size < length) {
    const word = vocabulary[index % vocabulary.length] ?? 'event'

    words.push(word)

    size += word.length + 1

    index = (index * 31 + 7) % 104_729
  }

  return words.join(' ').slice(0, length)
}

const responseEvents = (turn: number, response: number) => {
  const runId = `run-${turn}`
  const responseId = `response-${turn}-${response}`
  const toolCallId = `call-${turn}-${response}`
  const nestedId = `${toolCallId}-read`
  const cellId = `cell-${turn}-${response}`
  const seed = turn * 31 + response

  const model = [
    {
      _tag: 'ItemCompleted',
      runId,
      responseId,
      item: { _tag: 'Reasoning', text: prose(2400, seed) },
    },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId,
      item: {
        _tag: 'ToolCall',
        toolCallId,
        name: 'exec',
        arguments: { code: prose(2400, seed + 1) },
      },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId },
    {
      _tag: 'ResponseEnded',
      runId,
      responseId,
      model: 'gpt-6.2-sol',
      usage: { input: 40_000 + seed, output: 900, cacheRead: 38_000, cacheWrite: 0 },
      promptCharacters: 160_000,
    },
  ]

  const cell = [
    { _tag: 'CellStarted', runId, cellId, toolCallId },
    {
      _tag: 'ToolCallStarted',
      runId,
      toolCallId: nestedId,
      nested: { cellId, line: 1, name: 'read', arguments: { path: `src/file-${seed % 97}.ts` } },
    },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: nestedId,
      outcome: { _tag: 'Completed', content: prose(6000, seed + 2) },
      nested: { cellId, line: 1 },
    },
    { _tag: 'CellEnded', runId, cellId, status: 'Completed' },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: prose(4000, seed + 3) },
    },
  ]

  return { model, cell }
}

const turnEvents = (turn: number, responses: number) => {
  const runId = `run-${turn}`
  const inputId = `input-${turn}`

  const opening = [
    {
      _tag: 'InputQueued',
      inputId,
      text: prose(400, turn),
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
    },
    { _tag: 'InputAccepted', inputId, runId },
  ]

  const closing = [
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: `response-${turn}-final`,
      item: { _tag: 'AssistantText', text: prose(1500, turn + 7) },
    },
    { _tag: 'RunEnded', runId },
  ]

  const work = Array.from({ length: responses }, (_, response) => responseEvents(turn, response))

  return { opening, work, closing }
}

export const historyOf = (events: number, seed: number) => {
  const payloads: Array<string> = []

  for (let turn = 0; payloads.length < events; turn++) {
    const { opening, work, closing } = turnEvents(seed * 10_000 + turn, 12)
    const middle = work.flatMap(({ model, cell }) => [...model, ...cell])

    for (const event of [...opening, ...middle, ...closing]) {
      payloads.push(JSON.stringify(event))
    }
  }

  return payloads.slice(0, events)
}

const commit = (events: ReadonlyArray<unknown>, reads: number) => ({
  events: events.map((event) => decodeEvent(event)),
  reads,
})

export const turnCommits = (turn: number) => {
  const { opening, closing } = turnEvents(turn, 0)
  const { model, cell } = responseEvents(turn, 0)

  return [commit(opening, 2), commit(model, 1), commit(cell, 2), commit(closing, 1)]
}

export type SeededPayload = string | StoredPayload

type SeededThread = { readonly id: string; readonly payloads: ReadonlyArray<SeededPayload> }

export const seedDatabase = (
  filename: string,
  cwd: string,
  threads: ReadonlyArray<SeededThread>,
) => {
  using database = new Database(filename)

  database.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS projects (path TEXT PRIMARY KEY, name TEXT, removed_at INTEGER) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY NOT NULL, cwd TEXT NOT NULL, system_prompt TEXT NOT NULL, model TEXT NOT NULL,
      thinking TEXT NOT NULL, speed TEXT NOT NULL, read_sequence INTEGER NOT NULL DEFAULT 0,
      project TEXT, coordinator TEXT, account TEXT, archived_at INTEGER, title TEXT, pinned_at INTEGER
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS thread_events (
      thread_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK (sequence > 0), payload TEXT NOT NULL,
      recorded_at INTEGER, output_zstd BLOB, PRIMARY KEY (thread_id, sequence)
    ) WITHOUT ROWID;
  `)

  const insertThread = database.prepare(
    "INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, read_sequence) VALUES (?, ?, '', 'gpt-6.2-sol', 'medium', 'standard', 0)",
  )

  const insertEvent = database.prepare(
    'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at, output_zstd) VALUES (?, ?, ?, ?, ?)',
  )

  database.transaction(() => {
    for (const { id, payloads } of threads) {
      insertThread.run(id, cwd)

      payloads.forEach((row, index) => {
        const payload = typeof row === 'string' ? row : row.payload
        const output = typeof row === 'string' ? null : (row.output_zstd ?? null)

        insertEvent.run(id, index + 1, payload, 1_800_000_000_000 + index, output)
      })
    }
  })()
}

export const sourceHistories = (path: string, ids: ReadonlyArray<string>) => {
  using database = new Database(path, { readonly: true })

  const select = database.query<StoredPayload, [string]>(
    'SELECT * FROM thread_events WHERE thread_id = ? ORDER BY sequence',
  )

  return ids.map((id, index) => ({
    id: `source-${index + 1}`,
    payloads: select.all(id),
  }))
}
