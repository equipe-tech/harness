import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { localDatabase } from '@harness/server/local-connection'
import { withLocalServer } from '@harness/server/local-server'
import { Clock, ConfigProvider, Deferred, Effect, FileSystem, Latch, Redacted } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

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

const duringStartup = Effect.gen(function* () {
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

    const { link, socket } = yield* attach.pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        sleep: (delay) =>
          publish.open.pipe(
            Effect.andThen(Deferred.await(published)),
            Effect.andThen(clock.adjust(delay)),
          ),
      }),
      Effect.scoped,
    )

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
  expect(await run(duringStartup)).toBe(200)
})

test('refuses untrusted server state without waiting for publication', async () => {
  const refusal = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const state = `${yield* localDatabase}.server.json`

      yield* fs.writeFileString(state, '{}')

      yield* fs.chmod(state, 0o644)

      return yield* attach.pipe(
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
