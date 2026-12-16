import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { TraceLine } from '@harness/contracts/server-trace'
import type { TraceRecord } from '@harness/contracts/server-trace'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Effect, Layer, Redacted, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { makeServerTrace } from './server-trace.ts'
import { serveWorkspace } from './server.ts'

const decodeLine = Schema.decodeUnknownSync(TraceLine)

const readTrace = async (file: string) =>
  (await readFile(file, 'utf8'))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => decodeLine(line))

const vitals = (at: number): TraceRecord => ({
  _tag: 'Vitals',
  at,
  rssBytes: 1,
  heapUsedBytes: 1,
  cpuPercent: 0,
  loopLagMaxMs: 0,
  loadAverage: 0,
  cpuCount: 1,
  diskFreeBytes: 1,
  children: [],
})

const execCommand = (cmd: string, toolCallId: string) =>
  Effect.gen(function* () {
    const sessions = yield* CommandSessions

    return yield* sessions.exec(
      { cmd, shell: '/bin/sh', login: false, yield_time_ms: 30_000 },
      {
        threadId: ThreadId.make('short'),
        runId: RunId.make('run'),
        toolCallId: ToolCallId.make(toolCallId),
        workingDirectory: process.cwd(),
      },
    )
  })

test('records ended spans with the parent span id of the enclosing span', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'harness-trace-')), 'threads.sqlite.trace.ndjson')

  await Effect.gen(function* () {
    const { tracer } = yield* makeServerTrace(file)

    yield* TestClock.adjust('20 millis').pipe(
      Effect.withSpan('Inner.work', { attributes: { tool: 'exec_command', nested: false } }),
      Effect.withSpan('Outer.work'),
      Effect.withTracer(tracer),
    )
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise)

  const [inner, outer] = (await readTrace(file)).filter((record) => record._tag === 'Span')

  expect(inner).toMatchObject({
    _tag: 'Span',
    name: 'Inner.work',
    durationMs: 20,
    status: 'Ok',
    attributes: { tool: 'exec_command', nested: false },
  })

  expect(outer).toMatchObject({ _tag: 'Span', name: 'Outer.work', durationMs: 20 })

  expect(outer).not.toHaveProperty('parentSpanId')

  expect(inner?.parentSpanId).toBe(outer?.spanId ?? 'missing outer span')
})

test('only authenticated bounded recovery reports become fast server spans', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-recovery-'))

  const file = join(directory, 'trace.ndjson')

  const report = {
    cause: 'PingTimeout',
    outcome: 'Synchronized',
    connectedMs: 604_800_000,
    recoveryMs: 3210,
  }

  try {
    await Effect.gen(function* () {
      const { tracer } = yield* makeServerTrace(file)

      const { url } = yield* serveWorkspace({
        port: 0,
        token: Redacted.make('private-token'),
        workspace: previewWorkspace,
        folders: previewProjectFolders,
      }).pipe(Effect.withTracer(tracer))

      const post = (payload: unknown, token = 'private-token') =>
        Effect.promise(async () => {
          const response = await fetch(new URL('/rpc/', url), {
            method: 'POST',
            headers: {
              Origin: url.origin,
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              _tag: 'Request',
              tag: 'ReportWorkspaceRecovery',
              id: '1',
              headers: [],
              payload,
            }),
          })

          return response.ok ? response.json() : response.status
        })

      expect(yield* post(report, 'wrong')).toBe(401)

      for (const invalid of [
        { cause: 'private reason' },
        { outcome: 'private outcome' },
        { threadId: 'private-id' },
        { connectedMs: 604_800_001 },
        { recoveryMs: -1 },
        { recoveryMs: 0.5 },
        { recoveryMs: '10' },
        { recoveryMs: null },
        { recoveryMs: 604_800_001 },
      ]) {
        expect(yield* post({ ...report, ...invalid })).toMatchObject([
          { exit: { _tag: 'Failure' } },
        ])
      }

      for (let i = 0; i < 18; i++) {
        expect(yield* post({ ...report, recoveryMs: i })).toMatchObject([
          { exit: { _tag: 'Success' } },
        ])
      }

      yield* TestClock.adjust('1 minute')

      expect(yield* post(report)).toMatchObject([{ exit: { _tag: 'Success' } }])
    }).pipe(
      Effect.scoped,
      Effect.provide([BunServices.layer, TestClock.layer()]),
      Effect.runPromise,
    )

    const recoveries = `${file}.recoveries`

    const spans = (await readTrace(recoveries)).filter((record) => record._tag === 'Span')

    expect(spans.map((span) => span.attributes['recoveryMs'])).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 3210,
    ])

    expect(spans.at(-1)).toMatchObject({
      name: 'Browser.workspaceRecovery',
      durationMs: 0,
      status: 'Ok',
      attributes: report,
    })

    expect(await readFile(recoveries, 'utf8')).not.toContain('private')

    expect(existsSync(file)).toBe(false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('records every command process, and fails one that exits nonzero', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'harness-trace-')), 'threads.sqlite.trace.ndjson')

  await Effect.gen(function* () {
    const { tracer } = yield* makeServerTrace(file)

    yield* Effect.all([execCommand('exit 0', 'ok'), execCommand('exit 3', 'failed')]).pipe(
      Effect.provide(CommandSessions.layer.pipe(Layer.provide(BunServices.layer))),
      Effect.withTracer(tracer),
    )
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise)

  const commands = (await readTrace(file)).filter(
    (record): record is Extract<TraceRecord, { readonly _tag: 'Span' }> =>
      record._tag === 'Span' && record.name === 'Command.process',
  )

  expect(commands).toMatchObject([
    { durationMs: 0, status: 'Ok', attributes: { toolCallId: 'ok', exitCode: 0 } },
    { durationMs: 0, status: 'Failed', attributes: { toolCallId: 'failed', exitCode: 3 } },
  ])

  for (const { attributes } of commands) {
    expect(attributes).not.toHaveProperty('cmd')
    expect(attributes).not.toHaveProperty('cwd')
  }
})

test('records fast history commits and a batch that rolls back as one span each', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-history-trace-'))

  const database = join(directory, 'threads.sqlite')
  const file = `${database}.trace.ndjson`
  const id = ThreadId.make('traced')
  const event = { _tag: 'RunEnded', runId: RunId.make('finished') } as const

  try {
    await Effect.gen(function* () {
      const { tracer } = yield* makeServerTrace(file)

      yield* ThreadStore.use((store) =>
        Effect.gen(function* () {
          yield* store.append(id, event)

          yield* store.appendBatch(id, [event, event])

          using db = new Database(database)

          db.run(`CREATE TRIGGER reject_fifth BEFORE INSERT ON thread_events WHEN NEW.sequence = 5
            BEGIN SELECT RAISE(ABORT, 'rejected'); END`)

          yield* Effect.flip(store.appendBatch(id, [event, event]))

          expect(yield* store.read(id)).toHaveLength(3)
        }),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)), Effect.withTracer(tracer))
    }).pipe(
      Effect.scoped,
      Effect.provide([BunServices.layer, TestClock.layer()]),
      Effect.runPromise,
    )

    const writes = (await readTrace(file)).filter(
      (record) => record._tag === 'Span' && record.name === 'ThreadStore.write',
    )

    expect(writes).toMatchObject([
      { durationMs: 0, status: 'Ok', attributes: { threadId: 'traced', eventCount: 1 } },
      { durationMs: 0, status: 'Ok', attributes: { threadId: 'traced', eventCount: 2 } },
      { durationMs: 0, status: 'Failed', attributes: { threadId: 'traced', eventCount: 2 } },
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('rotates to one previous file when the trace passes its size limit', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'harness-trace-')), 'threads.sqlite.trace.ndjson')

  const writeOne = (at: number) =>
    Effect.gen(function* () {
      const { write } = yield* makeServerTrace(file, 200)

      write(vitals(at))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  await writeOne(1)

  await writeOne(2)

  await writeOne(3)

  expect(await readTrace(file)).toEqual([vitals(3)])

  expect(await readTrace(`${file}.1`)).toEqual([vitals(2)])

  expect(existsSync(`${file}.2`)).toBe(false)
})

test('drains queued trace records when the writer scope closes', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'harness-trace-')), 'threads.sqlite.trace.ndjson')

  await Effect.gen(function* () {
    const { write } = yield* makeServerTrace(file)

    write(vitals(1))

    write(vitals(2))

    write(vitals(3))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(await readTrace(file)).toEqual([vitals(1), vitals(2), vitals(3)])
})

test('retries trace rotation after a failed rename', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'harness-trace-')), 'threads.sqlite.trace.ndjson')

  const writeOne = (at: number) =>
    Effect.gen(function* () {
      const { write } = yield* makeServerTrace(file, 200)

      write(vitals(at))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  await writeOne(1)

  await mkdir(`${file}.1`)

  await writeFile(join(`${file}.1`, 'blocker'), '')

  await writeOne(2)

  await rm(`${file}.1`, { recursive: true, force: true })

  await writeOne(3)

  expect(await readTrace(`${file}.1`)).toEqual([vitals(1)])

  expect(await readTrace(file)).toEqual([vitals(3)])
})

test('keeps a command process span open until the process exits after its call yields', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'harness-trace-')), 'threads.sqlite.trace.ndjson')

  const context = {
    threadId: ThreadId.make('waiting'),
    runId: RunId.make('run'),
    toolCallId: ToolCallId.make('read'),
    workingDirectory: process.cwd(),
  }

  const openWhileRunning = await Effect.gen(function* () {
    const { tracer, openSpans } = yield* makeServerTrace(file)

    return yield* Effect.gen(function* () {
      const sessions = yield* CommandSessions

      const started = yield* sessions.exec(
        {
          stream_stdin: true,
          cmd: 'read line; exit 4',
          shell: '/bin/sh',
          login: false,
          yield_time_ms: 250,
        },
        context,
      )

      const open = Array.from(openSpans(), ({ name }) => name)

      if (started._tag === 'Running') {
        yield* sessions.write(
          { session_id: started.sessionId, chars: 'go\n', yield_time_ms: 30_000 },
          context,
        )
      }

      return { started: started._tag, open }
    }).pipe(
      Effect.provide(CommandSessions.layer.pipe(Layer.provide(BunServices.layer))),
      Effect.withTracer(tracer),
    )
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(openWhileRunning).toEqual({ started: 'Running', open: ['Command.process'] })

  expect(
    (await readTrace(file)).filter(
      (record) => record._tag === 'Span' && record.name === 'Command.process',
    ),
  ).toMatchObject([{ status: 'Failed', attributes: { toolCallId: 'read', exitCode: 4 } }])
})

test('refuses to append through a link or to a trace file that other users can read', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-trace-'))

  const linked = join(directory, 'linked.trace.ndjson')
  const shared = join(directory, 'shared.trace.ndjson')
  const target = join(directory, 'target')

  await writeFile(target, 'kept\n', { mode: 0o600 })

  await symlink(target, linked)

  await writeFile(shared, '', { mode: 0o600 })

  await chmod(shared, 0o644)

  await Effect.forEach([linked, shared], (file) =>
    Effect.gen(function* () {
      const { write } = yield* makeServerTrace(file)

      write(vitals(1))
    }).pipe(Effect.scoped),
  ).pipe(Effect.provide(BunServices.layer), Effect.runPromise)

  expect(await readFile(target, 'utf8')).toBe('kept\n')

  expect(await readFile(shared, 'utf8')).toBe('')
})

const call = (threadId: string, startedAt: number): TraceRecord => ({
  _tag: 'Span',
  name: 'Command.process',
  traceId: 'trace',
  spanId: `${threadId}-${startedAt}`,
  startedAt,
  durationMs: 1,
  status: 'Ok',
  attributes: { threadId, cmd: `echo ${threadId}` },
})

test('removes the records of forgotten threads from both trace files and drops their later records', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'harness-trace-')), 'threads.sqlite.trace.ndjson')

  const writeOne = (record: TraceRecord) =>
    Effect.gen(function* () {
      const { write } = yield* makeServerTrace(file, 300)

      write(record)
    }).pipe(Effect.scoped)

  await Effect.gen(function* () {
    yield* writeOne(call('deleted', 1))

    yield* writeOne(call('kept', 2))

    yield* writeOne(call('deleted', 3))

    const { write, forgetThreads } = yield* makeServerTrace(file, 300)

    yield* forgetThreads(['deleted'])

    write(call('deleted', 4))

    write(vitals(5))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect([...(await readTrace(`${file}.1`)), ...(await readTrace(file))]).toEqual([
    call('kept', 2),
    vitals(5),
  ])
})

test('a full diagnostic queue cannot drop a deletion or retain later command text', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-trace-'))

  const file = join(directory, 'trace.ndjson')

  try {
    await writeFile(file, `${JSON.stringify(call('deleted', 1))}\n`, { mode: 0o600 })

    await Effect.gen(function* () {
      const { write, forgetThreads } = yield* makeServerTrace(file)
      const sample = vitals(2)

      for (let i = 0; i < 10_000; i++) {
        write(sample)
      }

      yield* forgetThreads(['deleted'])

      const purged = yield* Effect.promise(() => readFile(file, 'utf8'))

      expect(purged.includes('echo deleted')).toBe(false)

      write(call('deleted', 3))

      write(call('kept', 4))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

    const text = await readFile(file, 'utf8')

    expect(text.includes('echo deleted')).toBe(false)
    expect(text.includes('echo kept')).toBe(true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('recovery bursts have their own queue and rotation independent of server diagnostics', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-recovery-'))

  const file = join(directory, 'trace.ndjson')
  const reports = `${file}.recoveries`

  try {
    await writeFile(reports, 'x'.repeat(1024 * 1024), { mode: 0o600 })

    await Effect.gen(function* () {
      const { write } = yield* makeServerTrace(file, 300)

      const report = {
        ...call('browser', 1),
        name: 'Browser.workspaceRecovery',
        attributes: { cause: 'PingTimeout', outcome: 'Snapshot', recoveryMs: 23 },
      } as const

      for (let i = 0; i < 10_001; i++) {
        write(report)
      }

      write(call('kept', 2))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

    expect((await readTrace(file)).length).toBe(1)

    expect(await readTrace(file)).toEqual([call('kept', 2)])

    expect(existsSync(`${file}.1`)).toBe(false)

    expect((await readFile(`${reports}.1`, 'utf8')).length).toBe(1024 * 1024)

    expect((await readTrace(reports)).length).toBe(64)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
