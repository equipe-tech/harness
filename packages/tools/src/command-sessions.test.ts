import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option } from 'effect'

import { CommandSessions } from './command-sessions.ts'
import { stageCommandRipgrep } from './ripgrep-binary.ts'

test('native commands get only the verified rg in a private directory until the layer closes', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const directory = yield* Effect.gen(function* () {
      const staged = yield* stageCommandRipgrep

      expect((yield* fs.stat(staged)).mode & 0o777).toBe(0o700)
      expect(yield* fs.readDirectory(staged)).toEqual(['rg'])

      const rg = Bun.which('rg', { PATH: staged })

      expect(rg).toBe(join(staged, 'rg'))

      const version = yield* Effect.promise(() => Bun.$`${join(staged, 'rg')} --version`.text())

      expect(version).toMatch(/^ripgrep \d+/)

      return staged
    }).pipe(Effect.scoped)

    return yield* fs.exists(directory)
  }).pipe(Effect.provide(BunServices.layer), Effect.runPromise)

  expect(result).toBe(false)
})

test('holds launches until checkout work finishes and never starts an interrupted waiter', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
      const checkout = join(directory, 'checkout')
      const alias = join(directory, 'alias')
      const subdirectory = join(alias, 'src')

      yield* fs.makeDirectory(checkout)

      yield* fs.symlink(checkout, alias)

      yield* fs.makeDirectory(subdirectory)

      const info = yield* fs.stat(subdirectory)
      const paths = new Map<string, Effect.Effect<string>>()

      for (const path of [checkout, alias, subdirectory]) {
        paths.set(path, Effect.succeed(yield* fs.realPath(path)))
      }

      const files = Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        stat: (path) => (path === subdirectory ? Effect.succeed(info) : fs.stat(path)),
        realPath: (path) => paths.get(path) ?? fs.realPath(path),
      })

      const services = yield* Layer.build(CommandSessions.layer.pipe(Layer.provide(files)))
      const sessions = Context.get(services, CommandSessions)
      const released = yield* Deferred.make<void>()

      const worker = {
        workingDirectory: alias,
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
          const cancelled = yield* Effect.forkChild(launch, { startImmediately: true })

          yield* Fiber.interrupt(cancelled)

          expect(Exit.hasInterrupts(yield* Fiber.await(cancelled))).toBe(true)

          expect((yield* sessions.sessionIds(worker.threadId)).size).toBe(0)

          const next = yield* Effect.forkChild(launch, { startImmediately: true })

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

      expect(yield* sessions.withIdleCheckout(alias, Effect.succeed('busy'))).toEqual(Option.none())
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})
