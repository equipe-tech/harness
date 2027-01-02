import { expect, test } from 'bun:test'

import { Deferred, Effect, Fiber, Schema, Stream } from 'effect'

import {
  assistantText,
  exec,
  responseEnded,
  runAndRead,
  runWithLoop,
  scriptedProvider,
  thread,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { RunStartGate } from './run-start-gate.ts'
import { defineTool } from './tool-registry.ts'

test('a run without tools never meets the gate, and a stop ends one that waits at it', async () => {
  let edits = 0

  const edit = defineTool({
    name: 'edit',
    description: 'Edit a file.',
    inputSchema: Schema.Struct({}),
    outputSchema: Schema.String,
    lockMode: 'exclusive',
    run: () => Effect.sync(() => String(++edits)),
  })

  const provider = scriptedProvider([
    () => Stream.make(assistantText('Nothing to change.'), responseEnded()),
    () => Stream.make(exec('change', 'await tools.edit({})'), responseEnded('ToolUse')),
  ])

  const { answered, stopped } = await runWithLoop(
    provider.layer,
    [edit],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const reached = yield* Deferred.make<void>()
      const gate = () => Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)
      const gated = runAndRead.pipe(Effect.provideService(RunStartGate, gate))

      yield* loop.submit(thread, 'Explain the code.', 'Interrupt')

      const answered = yield* gated

      yield* loop.submit(thread, 'Change the code.', 'Interrupt')

      const running = yield* Effect.forkChild(gated)

      yield* Deferred.await(reached)

      yield* loop.cancel(thread)

      return { answered, stopped: yield* Fiber.join(running) }
    }),
  )

  expect(answered.at(-1)?._tag).toBe('RunEnded')
  expect(stopped.map(({ _tag }) => _tag)).toContain('RunCancelled')
  expect(edits).toBe(0)
})
