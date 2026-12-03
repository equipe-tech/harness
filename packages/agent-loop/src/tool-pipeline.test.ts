import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Layer, Schema, TxReentrantLock } from 'effect'

import { ThreadStore } from './thread-store.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import { defineTool, ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'

const layer = (content: string) =>
  Layer.mergeAll(
    ToolRegistry.layer([
      defineTool({
        name: 'nested',
        description: 'Return the tool context and contents.',
        inputSchema: Schema.Struct({ path: Schema.String }),
        lockMode: 'none',
        run: ({ path }, { threadId, runId, toolCallId, workingDirectory }) =>
          Effect.succeed({ path, content, threadId, runId, toolCallId, workingDirectory }),
      }),
    ]),
    Layer.succeed(ToolWorkingDirectory, {
      forThread: (threadId) => Effect.sync(() => `/fixture/${threadId}`),
    }),
    ThreadStore.sqlite(':memory:'),
  )

test('runs a nested invocation without a response item or direct output projection', async () => {
  const content = 'complete\n'.repeat(10_000)

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const registry = yield* ToolRegistry
      const cwd = yield* ToolWorkingDirectory
      const lock = yield* TxReentrantLock.make()
      const cancel = yield* Deferred.make<void>()
      const execute = makeToolPipeline(store, registry, cwd)

      return yield* execute(
        ThreadId.make('worker'),
        { id: RunId.make('run'), lock, cancel },
        {
          name: 'nested',
          toolCallId: ToolCallId.make('cell-call'),
          arguments: { path: 'output.txt' },
        },
      )
    }).pipe(Effect.provide(layer(content))),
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
})
