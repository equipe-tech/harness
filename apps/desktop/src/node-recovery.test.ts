import { beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { DesktopNodeState } from '@harness/contracts/desktop-nodes'
import { Clock, Deferred, Effect, FileSystem, Option, Queue, Redacted, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { startPublishedNode } from '../../server/src/environment-node.fixture.ts'
import { bridge } from './desktop-nodes.fixture.ts'
import { lateTunnel } from './late-tunnel.fixture.ts'
import { manageNodes } from './node-management.ts'
import { settled } from './node-outage.fixture.ts'
import { nodeRegistry } from './node-registry.ts'
import { capture, loopbackPort, sshServerAt } from './ssh-server.fixture.ts'

const real = process.env.HARNESS_TEST_SSHD === '1'

const beforeLookup =
  (before: Effect.Effect<void>) => (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
    ChildProcessSpawner.make((command) =>
      command._tag === 'StandardCommand' &&
      command.args.some((arg) => String(arg).includes('node-info'))
        ? Effect.andThen(before, spawner.spawn(command))
        : spawner.spawn(command),
    )

const published = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'restart-' })
  const database = join(home, 'threads.sqlite')
  const config = join(home, 'route')
  const directory = join(home, 'nodes')
  const key = crypto.getRandomValues(new Uint8Array(32))
  const server = yield* startPublishedNode(database, key)

  const route = real
    ? (yield* sshServerAt(database)).route
    : {
        host: '127.0.0.1',
        port: loopbackPort(),
        user: 'client',
        knownHosts: join(home, 'known_hosts'),
        identityFile: join(home, 'key'),
      }

  if (!real) {
    yield* fs.writeFileString(route.knownHosts, '', { mode: 0o600 })
  }

  yield* fs.writeFileString(config, JSON.stringify(route), { mode: 0o600 })

  const databases = new Map([[route.port, database]])

  const manage = <A, E, R>(
    change: (nodes: ReturnType<typeof manageNodes>) => Effect.Effect<A, E, R>,
  ) =>
    change(manageNodes(directory)).pipe(
      Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, capture(databases).observe),
    )

  yield* manage((nodes) => nodes.add(server.id, config))

  return {
    id: server.id,
    registry: nodeRegistry(directory),
    desktop: bridge(directory, databases),
    manage,
    close: server.close,
    restart: (rotated?: Uint8Array) => startPublishedNode(database, rotated ?? key),
  }
})

type Node = Effect.Success<typeof published>

const restarted = Effect.fnUntraced(function* (
  during: (node: Node) => Effect.Effect<unknown, unknown, Effect.Services<typeof published>>,
  rotated?: Uint8Array,
) {
  const node = yield* published
  const context = yield* Effect.context<Effect.Services<typeof published>>()
  const back = yield* Deferred.make<void>()

  const change = yield* Effect.cached(
    during(node).pipe(Effect.orDie, Effect.provideContext(context)),
  )

  const lookup = Effect.andThen(Deferred.await(back), change)

  const desktop = yield* node.desktop.pipe(
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, beforeLookup(lookup)),
  )

  const states = yield* Queue.unbounded<DesktopNodeState>()

  desktop.nodes.subscribe((state) => Queue.offerUnsafe(states, state))

  const opened = yield* desktop.open(node.id)

  yield* opened.connect

  yield* settled(states)

  const before = yield* node.registry.get(node.id)
  const watch = yield* opened.workspace.pipe(Stream.toPull)

  yield* watch

  yield* node.close

  const server = yield* node.restart(rotated)

  yield* Deferred.succeed(back, undefined)

  const outcome = yield* settled(states)
  const listed = yield* Effect.promise(desktop.nodes.list)

  desktop.wake(true)

  yield* Effect.promise(desktop.nodes.list)

  const saved = yield* node.registry.get(node.id).pipe(Effect.option)

  yield* desktop.close

  return {
    before,
    outcome,
    saved,
    listed,
    id: node.id,
    socket: server.state.socket,
    states: desktop.states.map(({ state }) => state),
    connects: desktop.sent.filter(({ _tag }) => _tag === 'Connect').length,
  }
})

const readd = ({ id, registry }: Node) =>
  Effect.gen(function* () {
    const { ssh, server } = yield* registry.get(id)

    yield* registry.remove(id)

    yield* registry.add({ ssh, server })
  })

const restarts = Effect.all(
  {
    kept: restarted(() => Effect.void),
    removed: restarted(({ id, registry }) => registry.remove(id)),
    renewed: restarted(({ id, manage }) => manage((nodes) => nodes.update(id, 'renew'))),
    readded: restarted(readd),
    rotated: restarted(() => Effect.void, crypto.getRandomValues(new Uint8Array(32))),
  },
  { concurrency: 'unbounded' },
)

const resubscribed = Effect.gen(function* () {
  const node = yield* published
  const back = yield* Deferred.make<void>()
  let lookups = 0

  const desktop = yield* node.desktop.pipe(
    Effect.updateService(
      ChildProcessSpawner.ChildProcessSpawner,
      beforeLookup(
        Effect.suspend(() => {
          lookups += 1

          return Deferred.await(back)
        }),
      ),
    ),
  )

  const opened = yield* Effect.all([
    desktop.open(node.id),
    desktop.open(node.id),
    desktop.open(node.id),
  ])

  yield* opened[0].connect

  yield* node.close

  const server = yield* node.restart()

  yield* Deferred.succeed(back, undefined)

  const lists = yield* Effect.forEach(
    opened,
    ({ workspace }) => workspace.pipe(Stream.take(1), Stream.runCollect),
    { concurrency: 'unbounded' },
  )

  const saved = yield* node.registry.get(node.id)
  const states = desktop.states.map(({ state }) => state)

  yield* desktop.close

  return {
    lookups,
    states,
    saved: saved.server.socket,
    socket: server.state.socket,
    dials: desktop.tunnels.length,
    lists: lists.map((frames) => frames.map(({ reconnecting }) => reconnecting ?? false)),
  }
})

const replacedWhileDialing = Effect.fnUntraced(function* (
  during: (node: Node) => Effect.Effect<unknown, unknown, Effect.Services<typeof published>>,
) {
  const node = yield* published
  const context = yield* Effect.context<Effect.Services<typeof published>>()
  const tunnel = yield* lateTunnel
  let changed = false

  const desktop = yield* node.desktop.pipe(
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) =>
        Effect.suspend(() => {
          if (changed) {
            return Effect.succeed(command)
          }

          changed = true

          return during(node).pipe(
            Effect.orDie,
            Effect.provideContext(context),
            Effect.andThen(tunnel.delay(command)),
          )
        }).pipe(Effect.flatMap(spawner.spawn)),
      ),
    ),
    Effect.provideService(Clock.Clock, tunnel.clock),
  )

  const opened = yield* desktop.open(node.id)

  yield* opened.connect

  const states = desktop.states.map(({ state, reason }) => (reason ? `${state}:${reason}` : state))

  yield* Effect.promise(desktop.nodes.list)

  const last = desktop.states.at(-1)?.state
  const dials = desktop.tunnels.length

  yield* desktop.close

  return { states, last, dials }
})

const adoptions = Effect.all(
  {
    removed: replacedWhileDialing(({ id, registry }) => registry.remove(id)),
    renewed: replacedWhileDialing(({ id, manage }) => manage((nodes) => nodes.update(id, 'renew'))),
    readded: replacedWhileDialing(readd),
  },
  { concurrency: 'unbounded' },
)

const run = <A, E>(scenario: Effect.Effect<A, E, Effect.Services<typeof published>>) =>
  Effect.runPromise(
    scenario.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )

describe('a node that restarts on a new socket', () => {
  let observed: Effect.Success<typeof restarts>

  beforeAll(async () => {
    observed = await run(restarts)
  })

  test('returns with the saved session, one saved route and no new connection request', () => {
    const { id, before, outcome, saved, socket, states, listed, connects } = observed.kept
    const entry = Option.getOrThrow(saved)

    expect(outcome).toEqual({ id, state: 'Online' })
    expect(states).toEqual(['Connecting', 'Online', 'Reconnecting', 'Online'])
    expect(before.server.socket).not.toBe(socket)
    expect(entry.server.socket).toBe(socket)

    expect(Redacted.value(entry.server.session)).toBe(Redacted.value(before.server.session))

    expect(listed).toEqual([id])
    expect(connects).toBe(1)
  })

  test('does not restore a registration removed while it was being located', () => {
    const { id, outcome, saved, listed } = observed.removed

    expect(outcome).toEqual({ id, state: 'Offline', reason: 'NotFound' })
    expect(Option.isNone(saved)).toBe(true)
    expect(listed).toEqual([])
  })

  test('adopts a renewal that finished first instead of replacing it', () => {
    const { id, before, outcome, saved, socket } = observed.renewed
    const { server } = Option.getOrThrow(saved)

    expect(outcome).toEqual({ id, state: 'Online' })
    expect(server.socket).toBe(socket)
    expect(Redacted.value(server.session)).not.toBe(Redacted.value(before.server.session))
  })

  test('moves an identical registration that was removed and added again while it was located', () => {
    const { id, before, outcome, saved, socket, listed } = observed.readded
    const { server, revision } = Option.getOrThrow(saved)

    expect(outcome).toEqual({ id, state: 'Online' })
    expect(server.socket).toBe(socket)
    expect(revision).not.toBe(before.revision)
    expect(listed).toEqual([id])
  })

  test('stops when the saved session is refused and keeps the registration unchanged', () => {
    const { id, before, outcome, saved, states } = observed.rotated

    expect(outcome).toEqual({ id, state: 'Revalidate', reason: 'EnvironmentMismatch' })
    expect(Option.getOrThrow(saved)).toEqual(before)
    expect(states.at(-1)).toBe('Revalidate')
  })
})

describe('a node that restarts after its proof and before the first watch', () => {
  let observed: Effect.Success<typeof resubscribed>

  beforeAll(async () => {
    observed = await run(resubscribed)
  })

  test('moves every watch to the new socket after one shared check, without a wake or a call', () => {
    const { lists, states, saved, socket, lookups, dials } = observed

    expect(lists).toEqual([[false], [false], [false]])
    expect(states).toEqual(['Connecting', 'Online', 'Reconnecting', 'Online'])
    expect(saved).toBe(socket)
    expect(lookups).toBe(1)
    expect(dials).toBe(3)
  })
})

describe('a registration that changes while its new tunnel does not accept connections yet', () => {
  let observed: Effect.Success<typeof adoptions>

  beforeAll(async () => {
    observed = await run(adoptions)
  })

  test('never goes online once it was removed', () => {
    expect(observed.removed).toEqual({
      states: ['Connecting', 'Offline:NotFound'],
      last: 'Offline',
      dials: 1,
    })
  })

  test('connects through the current entry after a renewal or an identical re-registration', () => {
    const current = {
      states: ['Connecting', 'Online'],
      last: 'Online' as const,
      dials: 2,
    }

    expect(observed.renewed).toEqual(current)
    expect(observed.readded).toEqual(current)
  })
})
