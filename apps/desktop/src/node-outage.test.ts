import { beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { DesktopNodeState } from '@harness/contracts/desktop-nodes'
import { InputId } from '@harness/contracts/ids'
import { workspaceRpcPath } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, FileSystem, Option, Queue, Stream } from 'effect'

import { id as thread } from '../../server/src/environment-node.fixture.ts'
import { bridge, register } from './desktop-nodes.fixture.ts'
import { outage, settled } from './node-outage.fixture.ts'
import { nodeRegistry } from './node-registry.ts'

const pair = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'outage-' })
  const directory = join(home, 'nodes')
  const a = yield* register('first', directory)
  const b = yield* register('second', directory)

  return { a, b, directory, route: yield* outage(a.socket) }
})

const statesOf = (states: ReadonlyArray<DesktopNodeState>, id: string) =>
  states.flatMap(({ id: node, state, reason }) =>
    node === id ? [reason ? `${state}:${reason}` : state] : [],
  )

const unreachable = Effect.gen(function* () {
  const { a, b, directory, route } = yield* pair

  route.fail()

  const desktop = yield* route.attach(bridge(directory))
  const states = yield* Queue.unbounded<DesktopNodeState>()

  desktop.nodes.subscribe((state) => {
    if (state.id === a.id) {
      Queue.offerUnsafe(states, state)
    }
  })

  const left = yield* desktop.open(a.id)
  const right = yield* desktop.open(b.id)

  yield* right.connect

  yield* left.connect

  const offline = yield* settled(states)
  const other = yield* right.rpc.GetThread({ id: thread })

  yield* route.spent

  route.restore()

  desktop.wake(true)

  const online = yield* settled(states)
  const dialed = route.dials()

  const receipt = yield* left.rpc.SubmitThreadInput({
    id: thread,
    inputId: InputId.make('after-wake'),
    text: 'Once',
  })

  desktop.wake(true)

  const read = yield* left.rpc.GetThread({ id: thread })

  desktop.nodes.disconnect(a.id)

  desktop.wake(true)

  yield* Effect.promise(desktop.nodes.list)

  const sibling = yield* right.rpc.GetThread({ id: thread })

  const result = {
    offline,
    online,
    receipt,
    dialed,
    other: other.id,
    sibling: sibling.id,
    inputs: read.timeline.filter((item) => 'inputId' in item && item.inputId === 'after-wake')
      .length,
    redialed: route.dials() - dialed,
    left: statesOf(desktop.states, a.id),
    right: statesOf(desktop.states, b.id),
    connects: desktop.sent.filter((sent) => sent._tag === 'Connect' && sent.id === a.id).length,
    id: a.id,
  }

  yield* desktop.close

  return result
})

const blockedWrite = Effect.gen(function* () {
  const { a, b, directory, route } = yield* pair
  const writing = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()

  route.fail('Connection refused', 1)

  const desktop = yield* route.attach(
    bridge(directory, undefined, (event) =>
      event._tag === 'State' && event.id === a.id && event.state === 'Online'
        ? Effect.andThen(Deferred.succeed(writing, undefined), Deferred.await(release))
        : Effect.void,
    ),
  )

  const exhausted = yield* Deferred.make<void>()

  desktop.nodes.subscribe(({ id, state }) => {
    if (id === a.id && state === 'Offline' && Deferred.isDoneUnsafe(release)) {
      Deferred.doneUnsafe(exhausted, Effect.void)
    }
  })

  const left = yield* desktop.open(a.id)
  const right = yield* desktop.open(b.id)

  yield* right.connect

  yield* left.connect

  yield* Deferred.await(writing)

  const tunnel = desktop.tunnels.at(-1)

  route.fail()

  yield* tunnel?.child.kill() ?? Effect.die('Missing tunnel')

  const sibling = yield* right.rpc.GetThread({ id: thread })

  yield* Deferred.succeed(release, undefined)

  yield* Deferred.await(exhausted)

  const request = yield* Effect.flip(left.rpc.GetThread({ id: thread }))

  const result = {
    sibling: sibling.id,
    request: request._tag,
    left: statesOf(desktop.states, a.id),
    right: statesOf(desktop.states, b.id),
  }

  yield* desktop.close

  return result
})

const refused = Effect.gen(function* () {
  const { a, directory, route } = yield* pair

  route.fail('Received disconnect from 127.0.0.1 port 22:2: Too many authentication failures')

  const desktop = yield* route.attach(bridge(directory))
  const node = yield* desktop.open(a.id)

  yield* node.connect

  for (const verify of [true, false, true]) {
    desktop.wake(verify)
  }

  yield* Effect.promise(desktop.nodes.list)

  const result = { dials: route.dials(), states: statesOf(desktop.states, a.id) }

  yield* desktop.close

  return result
})

const unopenedSocket = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const { a, directory } = yield* pair
  const socket = join(yield* fs.makeTempDirectoryScoped({ directory: '/tmp' }), 'server.sock')
  const registry = nodeRegistry(directory)
  const probed = yield* Deferred.make<void>()
  const answer = yield* Deferred.make<void>()
  const proved = yield* Deferred.make<void>()
  let probing = false

  const proxy = Bun.serve({
    unix: socket,
    fetch: async (request) => {
      if (request.headers.has('upgrade')) {
        return new Response(null, { status: 503 })
      }

      const { pathname } = new URL(request.url)

      const reply = await fetch(`http://127.0.0.1${pathname}`, {
        unix: a.socket,
        method: request.method,
        headers: request.headers,
        body: await request.arrayBuffer(),
      })

      if (probing && pathname === workspaceRpcPath) {
        Deferred.doneUnsafe(probed, Effect.void)

        await Effect.runPromise(Deferred.await(answer))
      } else if (probing) {
        Deferred.doneUnsafe(proved, Effect.void)
      }

      return reply
    },
  })

  yield* Effect.addFinalizer(() => Effect.promise(() => proxy.stop(true)))

  const saved = yield* registry.get(a.id)

  yield* registry.replace(saved, { ssh: saved.ssh, server: { ...saved.server, socket } })

  const desktop = yield* bridge(directory)
  const node = yield* desktop.open(a.id)

  yield* node.connect

  probing = true

  desktop.wake(true)

  yield* Deferred.await(probed)

  yield* node.workspace.pipe(Stream.runHead, Effect.forkScoped)

  yield* Deferred.await(proved)

  yield* Deferred.succeed(answer, undefined)

  const read = yield* node.rpc.GetThread({ id: thread }).pipe(Effect.option)

  yield* Effect.promise(desktop.nodes.list)

  const result = {
    read: Option.getOrUndefined(read)?.id,
    dials: desktop.tunnels.length,
    states: statesOf(desktop.states, a.id),
  }

  yield* desktop.close

  return result
})

const scenarios = Effect.all(
  { unreachable, blockedWrite, refused, unopenedSocket },
  { concurrency: 'unbounded' },
)

let observed: Effect.Success<typeof scenarios>

beforeAll(async () => {
  observed = await Effect.runPromise(
    scenarios.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})

describe('a node that starts unreachable', () => {
  test('shows the failure at once, stops after eight attempts and returns on a wake', () => {
    const { id, offline, online, connects, inputs, dialed, left } = observed.unreachable

    expect(offline).toEqual({ id, state: 'Offline', reason: 'Connection' })
    expect(online).toEqual({ id, state: 'Online' })

    expect(left).toEqual(['Connecting', 'Offline:Connection', 'Connecting', 'Online', 'Offline'])

    expect(dialed).toBe(9)
    expect(connects).toBe(1)
    expect(inputs).toBe(1)
  })

  test('stays disconnected through a wake after an explicit disconnect and never affects its sibling', () => {
    const { redialed, right, other, sibling } = observed.unreachable

    expect(redialed).toBe(0)
    expect(right).toEqual(['Connecting', 'Online'])
    expect([other, sibling]).toEqual([thread, thread])
  })
})

test('a tunnel lost while its online state is being written still ends offline without a route', () => {
  const { left, right, sibling, request } = observed.blockedWrite

  expect(left).toEqual([
    'Connecting',
    'Offline:Connection',
    'Online',
    'Reconnecting',
    'Offline:Connection',
  ])

  expect(request).toBe('RpcClientError')
  expect(right).toEqual(['Connecting', 'Online'])
  expect(sibling).toBe(thread)
})

test('a login refused for too many keys is dialed once, even with wakes waiting', () => {
  expect(observed.refused).toEqual({
    dials: 1,
    states: ['Connecting', 'Revalidate:Authentication'],
  })
})

test('a socket that never opens neither cancels the check of a healthy node nor redials it', () => {
  expect(observed.unopenedSocket).toEqual({
    read: thread,
    dials: 1,
    states: ['Connecting', 'Online'],
  })
})
