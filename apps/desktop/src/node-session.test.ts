import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { DesktopNodeState } from '@harness/contracts/desktop-nodes'
import { Clock, Deferred, Duration, Effect, FileSystem, Redacted } from 'effect'
import { TestClock } from 'effect/testing'

import { bridge, register } from './desktop-nodes.fixture.ts'

const expiry = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'expiry-' })
  const directory = join(home, 'nodes')
  const { id, stored } = yield* register('idle', directory)
  const expires = Number(Redacted.value(stored.server.session).split('.', 1)[0])
  const live = yield* Clock.Clock
  const clock = yield* TestClock.make()

  yield* clock.setTime(yield* live.currentTimeMillis)

  const { nodes, tunnels, states } = yield* bridge(directory).pipe(
    Effect.provideService(Clock.Clock, {
      ...clock,
      sleep: (delay) => (Duration.toMillis(delay) < 1000 ? live.sleep(delay) : clock.sleep(delay)),
    }),
  )

  yield* Effect.promise(() => nodes.connect(id))

  const tunnel = tunnels[0]

  if (!tunnel) {
    return yield* Effect.die('Missing tunnel')
  }

  yield* clock.setTime(expires - 1)

  const online = states.at(-1)
  const running = yield* tunnel.child.isRunning
  const next = yield* Deferred.make<DesktopNodeState>()

  nodes.subscribe((state) => Deferred.doneUnsafe(next, Effect.succeed(state)))

  yield* clock.setTime(expires)

  const retired = yield* Deferred.await(next)

  return { id, online, running, retired, stillRunning: yield* tunnel.child.isRunning }
})

let observed: Effect.Success<typeof expiry>

beforeAll(async () => {
  observed = await Effect.runPromise(
    expiry.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})

test('an idle online node retires its tunnel at the saved pairing expiry without another RPC', () => {
  const { id, online, running, retired, stillRunning } = observed

  expect(online).toEqual({ id, state: 'Online' })
  expect(running).toBe(true)
  expect(retired).toEqual({ id, state: 'Revalidate', reason: 'Pairing' })
  expect(stillRunning).toBe(false)
})
