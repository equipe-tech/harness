import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { CommandWaitStarted } from '@harness/agent-loop/nested-waits'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'

import { CommandSessions } from './command-sessions.ts'

const context = {
  threadId: ThreadId.make('commands'),
  runId: RunId.make('run'),
  toolCallId: ToolCallId.make('call'),
  workingDirectory: process.cwd(),
}

const command = { shell: '/bin/sh', login: false, stream_stdin: true, cmd: 'read value' }

const stop = {
  requested: Effect.succeed('Interrupt' as const),
  commit: <A, E>(start: () => Effect.Effect<A, E>) => start(),
}

test('announces the wait of a launch and of a poll', async () => {
  let waits = 0

  await Effect.runPromise(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const { exec, write } = sessions

      const launched = yield* exec({ ...command, yield_time_ms: 250 }, context, stop)

      expect(launched._tag).toBe('Running')

      const session_id = launched._tag === 'Running' ? launched.sessionId : 0

      expect(waits).toBe(1)

      yield* write({ session_id }, context, stop)

      yield* sessions.closeThread(context.threadId)
    }).pipe(
      Effect.provideService(
        CommandWaitStarted,
        Effect.sync(() => {
          waits += 1
        }),
      ),
      Effect.provide(CommandSessions.layer.pipe(Layer.provide(BunServices.layer))),
      Effect.timeout('30 seconds'),
    ),
  )

  expect(waits).toBe(2)
})
