import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Layer, Tracer } from 'effect'

import { CommandSessions } from './command-sessions.ts'

const allocatedBytes = 64 * 1024 * 1024

test('records the exit and resource usage of a command process', async () => {
  const spans: Array<Tracer.NativeSpan> = []

  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options)

      spans.push(span)

      return span
    },
  })

  const cmd = `${process.execPath} -e "Buffer.alloc(${allocatedBytes}, 1)"`

  const result = await Effect.gen(function* () {
    const sessions = yield* CommandSessions

    return yield* sessions.exec(
      { cmd, shell: '/bin/sh', login: false, yield_time_ms: 30_000 },
      {
        threadId: ThreadId.make('usage'),
        runId: RunId.make('run'),
        toolCallId: ToolCallId.make('call'),
        workingDirectory: process.cwd(),
      },
    )
  }).pipe(
    Effect.withTracer(tracer),
    Effect.provide(CommandSessions.layer.pipe(Layer.provide(BunServices.layer))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  const span = spans.find(({ name }) => name === 'Command.process')
  const attributes = Object.fromEntries(span?.attributes ?? [])

  expect(result).toMatchObject({ _tag: 'Exited', exitCode: 0 })

  expect(span?.status._tag).toBe('Ended')

  expect(attributes).toMatchObject({
    threadId: 'usage',
    toolCallId: 'call',
    cmd,
    tty: false,
    exitCode: 0,
    pid: expect.any(Number),
    cpuUserMs: expect.any(Number),
    cpuSystemMs: expect.any(Number),
  })

  expect(attributes.largestPeakRssBytes).toBeGreaterThanOrEqual(allocatedBytes)
})
