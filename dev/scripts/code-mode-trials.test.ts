import { Database } from 'bun:sqlite'
import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Result } from 'effect'

import { trialTasks } from './code-mode-tasks.ts'
import { compareTrials } from './code-mode-trials.ts'

const directory = await mkdtemp(join(tmpdir(), 'code-mode-scores-'))

afterAll(() => rm(directory, { recursive: true, force: true }))

const settings = { model: 'stub', thinking: 'low', speed: 'standard' }

const manifest = (pairs: ReadonlyArray<unknown>) =>
  JSON.stringify({ baseline: 'a'.repeat(40), candidate: 'b'.repeat(40), settings, pairs })

const rejected = <Reason extends string>(reason: Reason) =>
  Result.fail({ pair: 1, side: 'candidate', reason } as const)

const sample = (
  name: string,
  input: number,
  options: {
    readonly prompt?: string
    readonly speed?: string
    readonly model?: string
    readonly cancelled?: boolean
    readonly outputLimit?: boolean
    readonly lookupOnly?: boolean
    readonly recovered?: boolean
    readonly paused?: boolean
    readonly rejectedCall?: boolean
  } = {},
) => {
  const id = `private-${name}`
  const database = join(directory, `${id}.sqlite`)
  using db = new Database(database)

  db.run('CREATE TABLE threads(id TEXT, coordinator TEXT, model TEXT, thinking TEXT, speed TEXT)')

  db.query('INSERT INTO threads VALUES (?, NULL, ?, ?, ?)').run(
    id,
    settings.model,
    settings.thinking,
    options.speed ?? settings.speed,
  )

  db.run(
    'CREATE TABLE thread_events(thread_id TEXT, sequence INTEGER, recorded_at INTEGER, payload TEXT)',
  )

  const insert = db.query('INSERT INTO thread_events VALUES(?,?,?,?)')
  const runId = 'run'
  const responseId = 'response'
  const inputId = 'input'
  const cellId = 'cell'
  const nested = { cellId, line: 1 }

  const events = [
    {
      _tag: 'InputQueued',
      inputId,
      text: options.prompt ?? trialTasks.command.prompt,
      account: 'private-account',
      attachments: [],
      mentions: [],
      delivery: 'Interrupt',
    },
    { _tag: 'InputAccepted', runId, inputId },
    ...(options.paused
      ? [{ _tag: 'RunPaused', runId, reason: 'TransportFailed', message: 'private-error' }]
      : []),
    { _tag: 'CellStarted', runId, cellId, toolCallId: 'exec' },
    ...(options.lookupOnly
      ? []
      : [
          {
            _tag: 'ToolCallStarted',
            runId,
            toolCallId: 'nested',
            nested: {
              ...nested,
              name: 'exec_command',
              arguments: { cmd: 'private-command', login: false },
            },
          },
          {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId: 'nested',
            nested,
            outcome: options.rejectedCall
              ? { _tag: 'Failed', message: 'private-error' }
              : { _tag: 'Completed', content: 'private-output' },
          },
        ]),
    {
      _tag: 'CellEnded',
      runId,
      cellId,
      status: options.recovered ? 'InterruptedByRestart' : 'Completed',
    },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: 'exec',
      outcome: { _tag: 'Completed', content: 'Script completed.' },
    },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId,
      item: { _tag: 'AssistantText', text: 'private-answer' },
    },
    {
      _tag: 'ResponseEnded',
      runId,
      responseId,
      model: options.model ?? settings.model,
      usage: { input, cacheRead: 2, cacheWrite: 1, output: 4 },
      promptCharacters: 20,
    },
    {
      _tag: options.cancelled ? 'RunCancelled' : 'RunEnded',
      runId,
      ...(options.outputLimit && {
        failure: { reason: 'OutputLimitReached', message: 'Incomplete' },
      }),
    },
  ]

  events.forEach((event, index) => insert.run(id, index + 1, 100 + index, JSON.stringify(event)))

  return { database, grade: 'pass' }
}

test('compares only joint successes per task and keeps incorrect and cancelled trials visible', () => {
  const edit = { prompt: trialTasks.edit.prompt }

  const input = manifest([
    { task: 'command', baseline: sample('a1', 5), candidate: sample('b1', 11) },
    { task: 'command', baseline: sample('a2', 17), candidate: sample('b2', 7) },
    {
      task: 'command',
      baseline: sample('a3', 75),
      candidate: { ...sample('b3', 1), grade: 'fail' },
    },
    {
      task: 'edit',
      baseline: sample('a4', 2, { ...edit, cancelled: true }),
      candidate: sample('b4', 6, edit),
    },
  ])

  const report = Result.getOrThrow(compareTrials(input))

  expect(report.summary).toMatchObject([
    {
      task: 'command',
      pairs: 3,
      baselinePasses: 3,
      candidatePasses: 2,
      bothPassed: 2,
      meanDelta: { inputTokens: -2 },
    },
    {
      task: 'edit',
      pairs: 1,
      baselinePasses: 0,
      candidatePasses: 1,
      bothPassed: 0,
      meanDelta: null,
    },
  ])

  expect(report.scores[2]?.candidate).toMatchObject({
    status: 'Ended',
    passed: false,
    metrics: { inputTokens: 4, requests: 1, nestedCalls: 1 },
  })

  expect(report.scores[3]?.baseline).toMatchObject({ status: 'Cancelled', passed: false })
  expect(JSON.stringify(report)).not.toContain('private-')
  expect(JSON.stringify(report)).not.toContain(trialTasks.command.prompt)
})

test('requires an independent grade and a completed nested call', () => {
  const baseline = sample('claim', 5, { rejectedCall: true })
  const candidate = sample('work', 10)

  expect(
    compareTrials(
      manifest([{ task: 'command', baseline, candidate: { database: candidate.database } }]),
    ),
  ).toEqual(Result.fail({ reason: 'InvalidManifest' }))

  expect(
    Result.getOrThrow(compareTrials(manifest([{ task: 'command', baseline, candidate }]))).scores[0]
      ?.baseline.passed,
  ).toBe(false)
})

test('rejects reused, resumed or mismatched recordings without exposing their contents', () => {
  const baseline = sample('reference', 5)

  const compare = (candidate: typeof baseline) =>
    compareTrials(manifest([{ task: 'command', baseline, candidate }]))

  expect(compare(baseline)).toEqual(rejected('ReusedThread'))

  expect(compare(sample('other', 5, { prompt: 'private-prompt' }))).toEqual(
    rejected('PromptMismatch'),
  )

  expect(compare(sample('fast', 5, { speed: 'fast' }))).toEqual(rejected('SettingsMismatch'))
  expect(compare(sample('different', 5, { model: 'other' }))).toEqual(rejected('SettingsMismatch'))
  expect(compare(sample('resume', 5, { paused: true }))).toEqual(rejected('AssistedOrResumed'))

  expect(compare(sample('recovered', 5, { recovered: true }))).toEqual(
    rejected('AssistedOrResumed'),
  )
})

test('rejects shared databases and never creates missing ones', async () => {
  const candidate = sample('shared', 4)
  const missing = join(directory, 'missing.sqlite')
  const baseline = sample('first', 3)
  const invalid = rejected('InvalidRecording')

  using db = new Database(candidate.database)

  db.run(
    "INSERT INTO thread_events SELECT 'foreign', sequence, recorded_at, payload FROM thread_events LIMIT 1",
  )

  expect(compareTrials(manifest([{ task: 'command', baseline, candidate }]))).toEqual(invalid)

  db.run("DELETE FROM thread_events WHERE thread_id = 'foreign'")

  db.run("INSERT INTO threads VALUES ('another', NULL, 'stub', 'low', 'standard')")

  expect(compareTrials(manifest([{ task: 'command', baseline, candidate }]))).toEqual(invalid)

  expect(
    compareTrials(
      manifest([{ task: 'command', baseline, candidate: { database: missing, grade: 'fail' } }]),
    ),
  ).toEqual(invalid)

  expect(await Bun.file(missing).exists()).toBe(false)
})

test('excludes incomplete answers and direct-only successes despite passing grades', () => {
  const report = Result.getOrThrow(
    compareTrials(
      manifest([
        {
          task: 'command',
          baseline: sample('partial', 7, { outputLimit: true }),
          candidate: sample('lookup', 8, { lookupOnly: true }),
        },
      ]),
    ),
  )

  expect(report.scores[0]).toMatchObject({
    baseline: { status: 'OutputLimitReached', passed: false, metrics: { completedNestedCalls: 1 } },
    candidate: { status: 'Ended', passed: false, metrics: { completedNestedCalls: 0 } },
  })

  expect(report.summary[0]).toMatchObject({ bothPassed: 0, meanDelta: null })
})

test('ends tool accounting at cancellation even when a nested result drains later', () => {
  const baseline = sample('before', 3)
  const candidate = sample('cleanup', 1, { cancelled: true })
  using db = new Database(candidate.database)

  db.run(
    `UPDATE thread_events SET sequence = 99, recorded_at = 198 WHERE json_extract(payload,'$.toolCallId') = 'nested' AND json_extract(payload,'$._tag') = 'ToolCallFinished'`,
  )

  const report = Result.getOrThrow(
    compareTrials(manifest([{ task: 'command', baseline, candidate }])),
  )

  expect(report.scores[0]?.candidate).toMatchObject({
    status: 'Cancelled',
    metrics: { nestedCalls: 1, completedNestedCalls: 0 },
  })
})
