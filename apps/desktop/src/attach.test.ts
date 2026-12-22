import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { localDatabase } from '@harness/server/local-connection'
import { withLocalServer } from '@harness/server/local-server'
import { waitForDesktopService } from '@harness/server/service-lifecycle'
import {
  Clock,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Latch,
  Redacted,
} from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { userService } from '../../server/src/service-manager.ts'
import { attach } from './attach.ts'
import { pairingUrl } from './navigation.ts'

const database = ConfigProvider.layer(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()

    return ConfigProvider.fromEnvRecord({
      HARNESS_DATABASE: join(directory, 'threads.sqlite'),
      HARNESS_PORT: '0',
    })
  }),
)

const run = <A, E>(program: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>) =>
  Effect.runPromise(
    program.pipe(
      Effect.scoped,
      Effect.provide(database),
      Effect.provide(BunServices.layer),
      Effect.timeout('30 seconds'),
    ),
  )

const serviceStartup = Effect.fnUntraced(function* (managed: boolean, notify: Effect.Effect<void>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* localDatabase
  const home = dirname(path)
  const registration = userService('darwin', home, 123, path, home)

  const manager = {
    ...registration,
    inspect: Effect.succeed({ loaded: true, pid: process.pid }),
    matchesProgram: () => Effect.succeed(managed),
  }

  yield* fs.makeDirectory(dirname(manager.file), { recursive: true, mode: 0o700 })

  yield* fs.writeFileString(
    manager.file,
    manager.program({ executable: process.execPath, entry: Bun.main }),
    { mode: 0o600 },
  )

  return yield* waitForDesktopService(path, manager, Bun.main, notify)
})

const duringStartup = (managed: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const locked = yield* Latch.make()
    const publish = yield* Latch.make()
    const published = yield* Deferred.make<URL>()

    const owner = withLocalServer((url) =>
      Effect.andThen(Deferred.succeed(published, url), Effect.never),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        rename: (from, to) =>
          to.endsWith('.server.json')
            ? locked.open.pipe(Effect.andThen(publish.await), Effect.andThen(fs.rename(from, to)))
            : fs.rename(from, to),
      }),
      Effect.andThen(Effect.die('Server stopped before the desktop finished pairing')),
    )

    const desktop = Effect.gen(function* () {
      yield* locked.await

      const conflict = yield* Effect.flip(withLocalServer(() => Effect.void))

      expect(conflict).toMatchObject({ _tag: 'ServerOwnershipError', reason: 'Owned' })

      const clock = yield* TestClock.make()

      const publishWhenReady = Effect.gen(function* () {
        if (managed && clock.currentTimeMillisUnsafe() < 50_000) {
          return
        }

        yield* publish.open

        yield* Deferred.await(published)
      })

      const notified = yield* Deferred.make<void>()
      const startup = serviceStartup(managed, Effect.asVoid(Deferred.succeed(notified, undefined)))

      const { link, socket } = yield* attach(startup).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: (delay) =>
            Duration.toMillis(delay) > 1000
              ? clock.sleep(delay)
              : clock.adjust(delay).pipe(Effect.andThen(publishWhenReady)),
        }),
        Effect.scoped,
      )

      expect(yield* Deferred.isDone(notified)).toBe(managed)

      const ownerUrl = yield* Deferred.await(published)

      const url = pairingUrl(Redacted.value(link))

      expect(url?.origin).toBe(ownerUrl.origin)

      const response = yield* Effect.promise(() =>
        fetch(new URL('/session', ownerUrl), {
          unix: socket,
          method: 'POST',
          headers: { Origin: ownerUrl.origin },
          body: new URLSearchParams(url?.hash.slice(1)).get('token'),
        }),
      )

      return response.status
    })

    return yield* Effect.raceFirst(owner, desktop)
  })

test('waits for the database owner to publish and leaves it running to redeem the link', async () => {
  expect(await run(duringStartup(false))).toBe(200)
})

test('reopening during a managed startup waits beyond the desktop timeout and pairs with its owner', async () => {
  expect(await run(duringStartup(true))).toBe(200)
})

test('a different loaded command cannot extend the short pairing wait', async () => {
  const refusal = await run(
    Effect.gen(function* () {
      const clock = yield* TestClock.make()
      const startup = serviceStartup(false, Effect.die('Waited for a different command'))

      return yield* attach(startup).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: (delay) =>
            Duration.toMillis(delay) > 1000 ? clock.sleep(delay) : clock.adjust(delay),
        }),
        Effect.flip,
      )
    }),
  )

  expect(refusal._tag).toBe('ServerNotRunning')
})

test('refuses untrusted server state without waiting for publication', async () => {
  const refusal = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const state = `${yield* localDatabase}.server.json`

      yield* fs.writeFileString(state, '{}')

      yield* fs.chmod(state, 0o644)

      return yield* attach(Effect.die('Waited on an untrusted server')).pipe(
        Effect.provideService(Clock.Clock, {
          ...(yield* TestClock.make()),
          sleep: () => Effect.die('Retried an untrusted server file'),
        }),
        Effect.flip,
      )
    }),
  )

  expect(refusal._tag).toBe('UntrustedServerFile')
})
