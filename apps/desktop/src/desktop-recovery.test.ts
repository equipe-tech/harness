import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, FileSystem, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { id } from '../../server/src/environment-node.fixture.ts'
import { workspaceFailure } from '../../web/src/workspace/services/WorkspaceClient.ts'
import { bridge, register } from './desktop-nodes.fixture.ts'
import { nodeRegistry } from './node-registry.ts'

const request = { id, inputId: InputId.make('in-flight'), text: 'Original' }

const barrier = Effect.gen(function* () {
  const entered = yield* Deferred.make<void>()
  const released = yield* Deferred.make<void>()

  return {
    pause: Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(released)),
    closing: Deferred.await(entered),
    release: Deferred.succeed(released, undefined),
  }
})

const gateTunnels =
  (gates: Map<ChildProcessSpawner.ChildProcessHandle, Effect.Effect<void>>) =>
  (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
    ChildProcessSpawner.make((command) =>
      spawner
        .spawn(command)
        .pipe(Effect.tap((child) => Effect.addFinalizer(() => gates.get(child) ?? Effect.void))),
    )

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'recovery-' })
  const directory = join(home, 'nodes')
  const started = yield* Deferred.make<void>()
  const finish = yield* Deferred.make<void>()

  const gate = Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(finish))

  const a = yield* register('first', directory, gate)
  const b = yield* register('second', directory)
  const gates = new Map<ChildProcessSpawner.ChildProcessHandle, Effect.Effect<void>>()

  const desktop = yield* bridge(directory).pipe(
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, gateTunnels(gates)),
  )

  const left = yield* desktop.open(a.id)
  const right = yield* desktop.open(b.id)

  yield* left.connect

  yield* right.connect

  const first = desktop.tunnels[0]

  if (!first) {
    return yield* Effect.die('Missing first tunnel')
  }

  desktop.hold()

  const sending = yield* left.rpc
    .SubmitThreadInput(request)
    .pipe(Effect.mapError(workspaceFailure), Effect.flip, Effect.forkScoped)

  const receipt = yield* desktop.held

  yield* Deferred.await(started)

  yield* first.child.kill()

  const lost = yield* Fiber.join(sending)

  yield* desktop.reconnected

  desktop.deliver(receipt)

  const echo = yield* left.rpc.GetThread({ id })

  const registry = nodeRegistry(directory)
  const [, second, replacement] = desktop.tunnels

  if (!second || !replacement) {
    return yield* Effect.die('Missing live tunnels')
  }

  const retiring = yield* barrier
  const later = yield* barrier

  yield* registry.remove(a.id)

  gates.set(replacement.child, retiring.pause)

  gates.set(second.child, later.pause)

  const refresh = yield* Effect.gen(function* () {
    const listing = desktop.nodes.list()
    const request = desktop.sent.at(-1)

    if (request?._tag !== 'List') {
      return yield* Effect.die('Missing registry request')
    }

    const order = () =>
      desktop.events.flatMap((event) => {
        if (event._tag === 'State' && event.id === a.id && event.state === 'Offline') {
          return [event.state]
        }

        return event._tag === 'Listed' && event.key === request.key ? [event._tag] : []
      })

    yield* retiring.closing

    const sibling = yield* right.rpc.GetThread({ id })
    const held = order()

    desktop.nodes.disconnect(b.id)

    yield* later.closing

    yield* registry.add(a.stored)

    yield* retiring.release

    const listed = yield* Effect.promise(() => listing)

    return { sibling, held, listed, order: order(), remaining: b.id }
  }).pipe(Effect.ensuring(Effect.andThen(retiring.release, later.release)))

  yield* desktop.close

  const activity = yield* Stream.toPull(a.server.working)
  const [active] = yield* activity

  yield* Deferred.succeed(finish, undefined)

  const [idle] = yield* activity
  const reopened = yield* bridge(directory)
  const target = yield* reopened.open(a.id)

  yield* target.connect

  const confirmed = yield* target.rpc.SubmitThreadInput(request)
  const completed = yield* target.rpc.GetThread({ id })

  yield* reopened.close

  const running = yield* Effect.forEach(
    [...desktop.tunnels, ...reopened.tunnels],
    ({ child }) => child.isRunning,
  )

  return {
    lost,
    echo,
    refresh,
    active,
    idle,
    confirmed,
    completed,
    running,
    calls: a.server.provider.requests.length,
  }
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await Effect.runPromise(
    scenario.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})

test('a lost receipt reconciles only with the owning node, even after the window closes', () => {
  const { lost, echo, active, idle, confirmed, completed, calls } = observed

  expect(lost.reason).toBe('Unavailable')
  expect(echo.timeline).toMatchObject([{ inputId: 'in-flight', text: 'Original' }])
  expect([active, idle]).toEqual([true, false])
  expect(confirmed).toBe(request.inputId)
  expect(completed.status).toBe('Done')
  expect(completed.timeline).toMatchObject([{ text: 'Original' }, { text: 'first' }])
  expect(calls).toBe(1)
})

test('a registry snapshot waits for its removal but not a later disconnect on another node', () => {
  const { sibling, held, listed, order, remaining } = observed.refresh

  expect(sibling.id).toBe(id)
  expect(sibling.timeline).toEqual([])
  expect(held).toEqual([])
  expect(listed).toEqual([remaining])
  expect(order).toEqual(['Offline', 'Listed'])
  expect(observed.running).not.toContain(true)
})
