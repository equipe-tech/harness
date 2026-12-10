import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { TraceLine } from '@harness/contracts/server-trace'
import type { TraceRecord } from '@harness/contracts/server-trace'
import { Effect, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { makeServerTrace } from './server-trace.ts'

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
