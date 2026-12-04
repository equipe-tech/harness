import { expect, test } from 'bun:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Layer, Schema, TxReentrantLock } from 'effect'

import { ThreadStore } from './thread-store.ts'
import { ToolOutputSpill } from './tool-output.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import { defineTool, ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'
import type { ToolContext, ToolOutput } from './tool-registry.ts'

const invokeNested = (output: (path: string, context: ToolContext) => ToolOutput) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const registry = yield* ToolRegistry
    const cwd = yield* ToolWorkingDirectory
    const lock = yield* TxReentrantLock.make()
    const cancel = yield* Deferred.make<void>()
    const execute = makeToolPipeline(store, registry, cwd)

    const result = yield* execute(
      ThreadId.make('worker'),
      { id: RunId.make('run'), lock, cancel },
      {
        name: 'nested',
        toolCallId: ToolCallId.make('cell-call'),
        arguments: { path: 'output.txt' },
      },
    )

    return { result, events: yield* store.read(ThreadId.make('worker')) }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ToolRegistry.layer([
          defineTool({
            name: 'nested',
            description: 'Return fixture output.',
            inputSchema: Schema.Struct({ path: Schema.String }),
            lockMode: 'none',
            run: ({ path }, context) => Effect.succeed(output(path, context)),
          }),
        ]),
        Layer.succeed(ToolWorkingDirectory, {
          forThread: (threadId) => Effect.sync(() => `/fixture/${threadId}`),
        }),
        ThreadStore.sqlite(':memory:'),
      ),
    ),
  )

test('runs a nested invocation without a response item or direct output projection', async () => {
  const content = 'complete\n'.repeat(10_000)

  const { result, events } = await Effect.runPromise(
    invokeNested((path, context) => ({ path, content, ...context })),
  )

  expect(result).toEqual({
    _tag: 'Completed',
    content: {
      content,
      path: 'output.txt',
      threadId: 'worker',
      runId: 'run',
      toolCallId: 'cell-call',
      workingDirectory: '/fixture/worker',
    },
  })

  expect(events.map(({ _tag }) => _tag)).toEqual(['ToolCallStarted', 'ToolCallFinished'])

  expect(events).toMatchObject([
    { runId: 'run', toolCallId: 'cell-call' },
    { runId: 'run', toolCallId: 'cell-call', outcome: result },
  ])
})

test('returns all oversized nested text without creating a spill file', async () => {
  const content = 'complete\n'.repeat(10_000)

  const directory = await mkdtemp(join(tmpdir(), 'harness-nested-output-'))

  try {
    const { result } = await Effect.runPromise(
      invokeNested(() => content).pipe(Effect.provide(ToolOutputSpill.layer(directory))),
    )

    expect(result).toEqual({ _tag: 'Completed', content })

    expect(await readdir(directory)).toEqual([])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
