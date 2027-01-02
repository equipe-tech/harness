import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { DesktopNodeState } from '@harness/contracts/desktop-nodes'
import { workspaceRpcPath } from '@harness/contracts/workspace-rpc'
import { Clock, Deferred, Duration, Effect, Fiber, FileSystem, Option, Redacted } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { id as thread } from '../../server/src/environment-node.fixture.ts'
import { bridge, register } from './desktop-nodes.fixture.ts'
import { clockWith } from './node-outage.fixture.ts'
import { nodeRegistry } from './node-registry.ts'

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

const refusal = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'refusal-' })
  const directory = join(home, 'nodes')
  const live = yield* Clock.Clock
  let ahead = 0

  const { id, stored } = yield* register('early', directory).pipe(
    Effect.provideService(
      Clock.Clock,
      clockWith(live, {
        currentTimeMillis: Effect.map(live.currentTimeMillis, (now) => now + ahead),
        currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe() + ahead,
      }),
    ),
  )

  const expires = Number(Redacted.value(stored.server.session).split('.', 1)[0])
  const probed = yield* Deferred.make<void>()

  const transport = async (...[input, init]: Parameters<typeof fetch>) => {
    const reply = await fetch(input, init)

    if (new URL(String(input)).pathname === workspaceRpcPath) {
      Deferred.doneUnsafe(probed, Effect.void)
    }

    return reply
  }

  const { nodes, open, tunnels, states, wake } = yield* bridge(directory).pipe(
    Effect.provideService(
      FetchHttpClient.Fetch,
      Object.assign(transport, { preconnect: fetch.preconnect }),
    ),
  )

  const node = yield* open(id)

  yield* node.connect

  wake(true)

  yield* Deferred.await(probed)

  const read = yield* node.rpc.GetThread({ id: thread })
  const answered = states.map(({ state }) => state)

  const next = yield* Deferred.make<DesktopNodeState>()

  nodes.subscribe((state) => Deferred.doneUnsafe(next, Effect.succeed(state)))

  ahead = expires

  wake(true)

  const retired = yield* Deferred.await(next)

  return { id, retired, read: read.id, answered, states, dials: tunnels.length }
})

const contended = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'contended-' })
  const directory = join(home, 'nodes')
  const a = yield* register('first', directory)
  const b = yield* register('second', directory)
  const live = yield* Clock.Clock
  const now = yield* live.currentTimeMillis
  let lock: Record<'waiting' | 'released', Deferred.Deferred<void>> | undefined

  const desktop = yield* bridge(directory).pipe(
    Effect.provideService(
      Clock.Clock,
      clockWith(live, {
        currentTimeMillis: Effect.succeed(now),
        currentTimeMillisUnsafe: () => now,
        sleep: (delay) =>
          lock && Duration.toMillis(delay) === 25
            ? Effect.andThen(
                Deferred.succeed(lock.waiting, undefined),
                Deferred.await(lock.released),
              )
            : live.sleep(delay),
      }),
    ),
  )

  const left = yield* desktop.open(a.id)
  const right = yield* desktop.open(b.id)

  yield* left.connect

  yield* right.connect

  using writer = new Database(join(directory, 'nodes.sqlite'), { readwrite: true })

  const listing = Effect.gen(function* () {
    const current = {
      waiting: yield* Deferred.make<void>(),
      released: yield* Deferred.make<void>(),
    }

    lock = current

    writer.run('BEGIN EXCLUSIVE')

    const ids = desktop.nodes.list()
    const request = desktop.sent.at(-1)

    yield* Deferred.await(current.waiting)

    return {
      ids: Effect.promise(() => ids),
      answers: () =>
        desktop.events.filter(
          (event) => 'key' in event && request?._tag === 'List' && event.key === request.key,
        ).length,
      release: Effect.suspend(() => {
        lock = undefined

        writer.run('COMMIT')

        return Deferred.succeed(current.released, undefined)
      }),
    }
  })

  const first = yield* listing
  const sibling = yield* right.rpc.GetThread({ id: thread })
  const early = first.answers()

  desktop.nodes.disconnect(a.id)

  const again = yield* left.connect.pipe(Effect.forkScoped({ startImmediately: true }))

  yield* first.release

  const listed = yield* first.ids

  yield* Fiber.join(again)

  const read = yield* left.rpc.GetThread({ id: thread })
  const second = yield* listing

  yield* desktop.close

  yield* Effect.exit(right.rpc.GetThread({ id: thread }))

  yield* second.release

  yield* Effect.promise(desktop.nodes.list)

  return {
    early,
    listed,
    sibling: sibling.id,
    read: read.id,
    ids: [a.id, b.id],
    states: desktop.states.flatMap(({ id, state }) => (id === a.id ? [state] : [])),
    late: second.answers(),
  }
})

const unpublished = Effect.fnUntraced(function* (stage: 'Negotiating' | 'Online') {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'unpublished-' })
  const directory = join(home, 'nodes')
  const absent = yield* Deferred.make<void>()
  const resumed = yield* Deferred.make<void>()
  const dialing = yield* Deferred.make<void>()
  const dialed = yield* Deferred.make<void>()
  let held = false

  yield* fs.makeDirectory(directory, { mode: 0o700 })

  const desktop = yield* bridge(directory).pipe(
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      stat: (path) => {
        if (path !== directory || held) {
          return fs.stat(path)
        }

        held = true

        return Deferred.succeed(absent, undefined).pipe(
          Effect.andThen(Deferred.await(resumed)),
          Effect.andThen(fs.stat(path)),
        )
      },
    }),
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) =>
        Deferred.succeed(dialing, undefined).pipe(
          Effect.andThen(Deferred.await(dialed)),
          Effect.andThen(spawner.spawn(command)),
        ),
      ),
    ),
  )

  const older = desktop.nodes.list()

  yield* Deferred.await(absent)

  const { id } = yield* register('first', directory)
  const listed = yield* Effect.promise(desktop.nodes.list)
  const node = yield* desktop.open(id)
  const connection = yield* node.connect.pipe(Effect.forkScoped({ startImmediately: true }))

  yield* Deferred.await(dialing)

  if (stage === 'Online') {
    yield* Deferred.succeed(dialed, undefined)

    yield* Fiber.join(connection)
  }

  yield* Deferred.succeed(resumed, undefined)

  const stale = yield* Effect.promise(() => older)

  yield* Deferred.succeed(dialed, undefined)

  yield* Fiber.join(connection)

  const read = yield* node.rpc.GetThread({ id: thread }).pipe(Effect.option)
  const kept = desktop.states.map(({ state }) => state)
  const dials = desktop.tunnels.length

  yield* nodeRegistry(directory).remove(id)

  const removed = yield* Effect.promise(desktop.nodes.list)

  const ending = desktop.events
    .slice(-2)
    .map((event) => (event._tag === 'State' ? `${event.state}:${event.reason}` : event._tag))

  yield* desktop.close

  return {
    id,
    listed,
    stale,
    read: Option.getOrUndefined(read)?.id,
    kept,
    dials,
    removed,
    ending,
  }
})

const scenarios = Effect.all(
  {
    expiry,
    refusal,
    contended,
    negotiating: unpublished('Negotiating'),
    connected: unpublished('Online'),
  },
  { concurrency: 'unbounded' },
)

let observed: Effect.Success<typeof scenarios>

beforeAll(async () => {
  observed = await Effect.runPromise(
    scenarios.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})

test('an idle online node retires its tunnel at the saved pairing expiry without another RPC', () => {
  const { id, online, running, retired, stillRunning } = observed.expiry

  expect(online).toEqual({ id, state: 'Online' })
  expect(running).toBe(true)
  expect(retired).toEqual({ id, state: 'Revalidate', reason: 'Pairing' })
  expect(stillRunning).toBe(false)
})

test('a wake keeps a connection whose node answers, even without the value that was read', () => {
  expect(observed.refusal.answered).toEqual(['Connecting', 'Online'])
  expect(observed.refusal.read).toBe(thread)
})

test('a wake retires a connection whose session the node clock already refuses', () => {
  const { id, retired, states, dials } = observed.refusal

  expect(retired).toEqual({ id, state: 'Revalidate', reason: 'Unauthorized' })
  expect(states.map(({ state }) => state)).toEqual(['Connecting', 'Online', 'Revalidate'])
  expect(dials).toBe(1)
})

test('a list that waits for the registry holds up neither another node nor a reconnection', () => {
  const { early, listed, sibling, read, ids, states } = observed.contended

  expect(sibling).toBe(thread)
  expect(early).toBe(0)
  expect(listed).toEqual(ids)
  expect(states).toEqual(['Connecting', 'Online', 'Offline', 'Connecting', 'Online'])
  expect(read).toBe(thread)
})

test('a list read before the first registration keeps a connection that was requested after it', () => {
  for (const { id, listed, stale, kept, dials, read } of [
    observed.negotiating,
    observed.connected,
  ]) {
    expect(listed).toEqual([id])
    expect(stale).toEqual([])
    expect(kept).toEqual(['Connecting', 'Online'])
    expect(dials).toBe(1)
    expect(read).toBe(thread)
  }
})

test('the next list still retires that connection before it answers, once the node is removed', () => {
  for (const { removed, ending } of [observed.negotiating, observed.connected]) {
    expect(removed).toEqual([])
    expect(ending).toEqual(['Offline:NotFound', 'Listed'])
  }
})

test('a list of a closed document never answers the next one', () => {
  expect(observed.contended.late).toBe(0)
})
