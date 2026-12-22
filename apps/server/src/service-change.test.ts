import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'

import { manageService } from './service-lifecycle.ts'
import { userService } from './service-manager.ts'

test('uninstall can stop a pending launch and a later install cannot confirm it', async () => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
      const database = join(home, 'test.sqlite')
      const checking = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()
      const registration = userService('darwin', home, 123, database, home)
      const running = { loaded: true, pid: process.pid }

      const owner = {
        pid: process.pid,
        socket: join(home, 'server.sock'),
        url: 'http://127.0.0.1:1',
      }

      let stopped = false

      const manager = {
        ...registration,
        ready: Effect.void,
        enable: Effect.void,
        start: Effect.void,
        inspect: Effect.succeed(running),
        stop: Effect.sync(() => {
          stopped = true
        }),
      }

      const first = yield* manageService('install', database, {
        ...manager,
        inspect: Deferred.succeed(checking, undefined).pipe(
          Effect.andThen(Deferred.await(proceed)),
          Effect.as(running),
        ),
      }).pipe(Effect.result, Effect.forkChild)

      yield* Deferred.await(checking)

      yield* manageService('uninstall', database, manager)

      const next = yield* manageService('install', database, {
        ...manager,
        start: fs
          .writeFileString(`${database}.server.json`, JSON.stringify(owner), { mode: 0o600 })
          .pipe(Effect.orDie),
      })

      yield* Deferred.succeed(proceed, undefined)

      return { stopped, next, first: yield* Fiber.join(first) }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )

  expect(observed.stopped).toBe(true)
  expect(observed.next).toContain(`pid ${process.pid}`)
  expect(observed.first).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ServiceError' } })
})
