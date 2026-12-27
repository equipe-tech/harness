import { expect, test } from 'bun:test'

import { claudeTranscript, codexTranscript, newTranscript } from './usage-transcripts.ts'
import type { TranscriptFormat } from './usage-transcripts.ts'

const readAll = (format: TranscriptFormat, lines: ReadonlyArray<unknown>) => {
  let state = newTranscript

  return lines.flatMap((line) => {
    const reading = format.read(JSON.stringify(line), state)

    state = reading.state

    return reading.records
  })
}

const tokens = (input: number, cached: number, output: number) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_input_tokens: 0,
  output_tokens: output,
  total_tokens: input + output,
})

type Tokens = ReturnType<typeof tokens>

const count = (timestamp: string, last: Tokens, total: Tokens) => ({
  timestamp,
  type: 'event_msg',
  payload: { type: 'token_count', info: { last_token_usage: last, total_token_usage: total } },
})

const context = { type: 'turn_context', payload: { model: 'gpt-6.2-sol', cwd: '/work/app' } }

const meta = {
  timestamp: '2026-12-20T10:00:00.000Z',
  type: 'session_meta',
  payload: { id: 'session', cwd: '/work' },
}

test('reads a Claude response with its hourly cache writes and advisor usage', () => {
  const records = readAll(claudeTranscript, [
    {
      type: 'assistant',
      timestamp: '2026-12-20T10:00:00.000Z',
      sessionId: 'session',
      requestId: 'request',
      cwd: '/work/app',
      message: {
        id: 'message',
        model: 'claude-opus-5-6',
        usage: {
          input_tokens: 2,
          output_tokens: 30,
          cache_read_input_tokens: 400,
          cache_creation_input_tokens: 50,
          cache_creation: { ephemeral_1h_input_tokens: 20 },
          speed: 'fast',
          iterations: [
            { type: 'message', input_tokens: 2, output_tokens: 30 },
            {
              type: 'advisor_message',
              model: 'claude-haiku-5-5',
              input_tokens: 7,
              output_tokens: 3,
            },
          ],
        },
      },
    },
  ])

  const shared = {
    session: 'session',
    project: '/work/app',
    speed: 'fast',
    at: Date.UTC(2026, 11, 20, 10),
  }

  expect(records).toEqual([
    {
      ...shared,
      id: 'claude:message:request',
      model: 'claude-opus-5-6',
      input: 2,
      output: 30,
      cacheRead: 400,
      cacheWrite: 50,
      cacheWriteHour: 20,
    },
    {
      ...shared,
      id: 'claude:message:request:1',
      model: 'claude-haiku-5-5',
      input: 7,
      output: 3,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWriteHour: 0,
    },
  ])
})

test('counts a Codex response once when its record and its snapshot both report it', () => {
  const usage = tokens(100, 60, 8)

  const records = readAll(codexTranscript, [
    meta,
    context,
    {
      type: 'event_msg',
      payload: { type: 'thread_settings_applied', thread_settings: { service_tier: 'priority' } },
    },
    {
      timestamp: '2026-12-20T10:00:05.000Z',
      type: 'token_usage_record',
      payload: { response_id: 'response', usage },
    },
    count('2026-12-20T10:00:05.010Z', usage, usage),
  ])

  expect(records).toEqual([
    {
      id: 'codex:response',
      session: 'session',
      project: '/work/app',
      model: 'gpt-6.2-sol',
      speed: 'fast',
      at: Date.UTC(2026, 11, 20, 10, 0, 5),
      input: 40,
      output: 8,
      cacheRead: 60,
      cacheWrite: 0,
      cacheWriteHour: 0,
    },
  ])
})

test('ignores a repeated Codex snapshot in a transcript without response records', () => {
  const first = tokens(100, 60, 8)

  const records = readAll(codexTranscript, [
    meta,
    context,
    count('2026-12-20T10:00:05.000Z', first, first),
    count('2026-12-20T10:00:09.000Z', first, first),
    count('2026-12-20T10:00:20.000Z', tokens(50, 0, 4), tokens(150, 60, 12)),
  ])

  expect(records.map(({ input, output }) => [input, output])).toEqual([
    [40, 8],
    [50, 4],
  ])
})

test('skips the history that a forked Codex session copies from its parent', () => {
  const copied = tokens(100, 60, 8)

  const records = readAll(codexTranscript, [
    { ...meta, payload: { ...meta.payload, forked_from_id: 'parent' } },
    context,
    count('2026-12-20T10:00:00.020Z', copied, copied),
    count('2026-12-20T10:00:12.000Z', tokens(50, 0, 4), tokens(150, 60, 12)),
  ])

  expect(records.map(({ input, output }) => [input, output])).toEqual([[50, 4]])
})

const recorded = (id: string, usage: Tokens) => ({
  timestamp: '2026-12-20T10:00:06.000Z',
  type: 'token_usage_record',
  payload: { response_id: id, usage },
})

test('replaces a Codex snapshot with the record of the same response that follows it', () => {
  const first = tokens(100, 60, 8)
  const second = tokens(50, 0, 4)

  const records = readAll(codexTranscript, [
    meta,
    context,
    count('2026-12-20T10:00:05.000Z', first, first),
    recorded('first', first),
    count('2026-12-20T10:00:07.000Z', second, tokens(150, 60, 12)),
    recorded('second', second),
  ])

  const [snapshot, ...rest] = records

  expect(rest.map(({ id, replaces, output }) => ({ id, replaces, output }))).toEqual([
    { id: 'codex:first', replaces: snapshot?.id, output: 8 },
    { id: 'codex:second', replaces: undefined, output: 4 },
  ])
})
