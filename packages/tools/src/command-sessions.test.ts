import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Option, Queue } from 'effect'

import { CommandSessions } from './command-sessions.ts'

test('holds launches until checkout work finishes and never starts an interrupted waiter', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const checkout = yield* fs.makeTempDirectoryScoped()
      const subdirectory = join(checkout, 'src')
      const checked = yield* Queue.unbounded<void>()

      yield* fs.makeDirectory(subdirectory)

      const files = Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        stat: (path) =>
          path === subdirectory
            ? fs.stat(path).pipe(Effect.tap(() => Queue.offer(checked, undefined)))
            : fs.stat(path),
      })

      const services = yield* Layer.build(CommandSessions.layer.pipe(Layer.provide(files)))
      const sessions = Context.get(services, CommandSessions)
      const released = yield* Deferred.make<void>()

      const worker = {
        workingDirectory: checkout,
        threadId: ThreadId.make('worker'),
        runId: RunId.make('run'),
        toolCallId: ToolCallId.make('launch'),
      }

      const launch = sessions.exec(
        {
          cmd: 'read value',
          shell: '/bin/sh',
          login: false,
          workdir: 'src',
          stream_stdin: true,
        },
        worker,
        {
          requested: Deferred.await(released).pipe(Effect.as('Interrupt')),
          commit: (start) => Effect.uninterruptible(Effect.suspend(start)),
        },
      )

      const held = yield* sessions.withIdleCheckout(
        checkout,
        Effect.gen(function* () {
          const cancelled = yield* Effect.forkChild(launch)

          yield* Queue.take(checked)

          yield* Fiber.interrupt(cancelled)

          const next = yield* Effect.forkChild(launch)

          yield* Queue.take(checked)

          expect(yield* sessions.withIdleCheckout(subdirectory, Effect.succeed('free'))).toEqual(
            Option.some('free'),
          )

          expect((yield* sessions.sessionIds(worker.threadId)).size).toBe(0)

          return next
        }),
      )

      yield* Deferred.succeed(released, undefined)

      expect(yield* Fiber.join(Option.getOrThrow(held))).toMatchObject({ _tag: 'Running' })
      expect((yield* sessions.sessionIds(worker.threadId)).size).toBe(1)

      expect(yield* sessions.withIdleCheckout(checkout, Effect.succeed('busy'))).toEqual(
        Option.none(),
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})
