import { beforeAll, describe, expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { EnvironmentId, InputId } from '@harness/contracts/ids'
import { workspaceEnvironment } from '@harness/contracts/workspace-environment'
import { Deferred, Effect, Fiber, FileSystem, Option, Redacted, Stream } from 'effect'

import { upload } from '../../server/src/attachments.fixture.ts'
import { id as thread } from '../../server/src/environment-node.fixture.ts'
import { publishProject } from '../../server/src/project-node.fixture.ts'
import { remoteStart } from '../../server/src/remote-project.fixture.ts'
import { workspaceFailure } from '../../web/src/workspace/services/WorkspaceClient.ts'
import { bridge, register } from './desktop-nodes.fixture.ts'
import { manageNodes } from './node-management.ts'
import { nodeRegistry } from './node-registry.ts'
import { sshServerAt } from './ssh-server.fixture.ts'

const real = process.env.HARNESS_TEST_SSHD === '1'

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'transport-' })
  const directory = join(home, 'nodes')
  const a = yield* register('first', directory)
  const b = yield* register('second', directory)
  const legacy = EnvironmentId.make(crypto.randomUUID())
  const expired = EnvironmentId.make(crypto.randomUUID())
  const mismatch = EnvironmentId.make(crypto.randomUUID())
  const registry = nodeRegistry(directory)

  yield* registry.add({
    ...a.stored,
    server: {
      ...a.stored.server,
      environment: workspaceEnvironment(legacy),
      session: Redacted.make(`4700000000000.v1.${'a'.repeat(43)}`),
    },
  })

  yield* registry.add({
    ...a.stored,
    server: {
      ...a.stored.server,
      environment: workspaceEnvironment(expired),
      session: Redacted.make(`1700000000000.node-v1.${'a'.repeat(43)}`),
    },
  })

  yield* registry.add({
    ...a.stored,
    server: { ...a.stored.server, environment: workspaceEnvironment(mismatch) },
  })

  const desktop = yield* bridge(directory)
  const { nodes, open, tunnels, states } = desktop
  const listed = yield* Effect.promise(nodes.list)
  const left = yield* open(a.id)
  const right = yield* open(b.id)
  const pull = yield* left.workspace.pipe(Stream.rechunk(1), Stream.toPull)
  const first = yield* pull.pipe(Effect.forkScoped)
  const input = InputId.make('same-input')
  const request = { id: thread, text: 'remote', inputId: input }

  const offline = yield* left.rpc
    .SubmitThreadInput(request)
    .pipe(Effect.mapError(workspaceFailure), Effect.flip)

  const before = desktop.sent.map((request) => request._tag)

  yield* Effect.promise(() => nodes.connect(legacy))

  yield* Effect.promise(() => nodes.connect(expired))

  const openedLegacy = tunnels.length

  yield* Effect.promise(() => nodes.connect(mismatch))

  yield* left.connect

  const active = tunnels.at(-1)

  if (!active) {
    return yield* Effect.die('Missing tunnel')
  }

  const [initial] = yield* Fiber.join(first)

  yield* right.connect

  const details = yield* left.detail(thread).pipe(Stream.rechunk(1), Stream.toPull)
  const [detail] = yield* details
  const beforeDrop = yield* left.rpc.GetThread({ id: thread })
  const other = yield* right.rpc.GetThread({ id: thread })
  const attachment = yield* left.rpc.UploadAttachment(upload)

  desktop.hold()

  const read = yield* left.rpc
    .GetThread({ id: thread })
    .pipe(Effect.mapError(workspaceFailure), Effect.flip, Effect.forkScoped)

  const held = yield* desktop.held

  const oldRequest = desktop.sent.find(
    (request) =>
      request._tag === 'Command' && request.id === a.id && request.rpc.tag === 'GetThread',
  )

  if (!oldRequest) {
    return yield* Effect.die('Missing thread read')
  }

  yield* active.child.kill()

  const retired = yield* Fiber.join(read)
  const [stale] = yield* pull
  const [retrying] = yield* details

  yield* desktop.reconnected

  desktop.deliver(held)

  const obsolete = yield* desktop.replay(oldRequest)

  const [fresh] = yield* pull
  const [latest] = yield* details
  const receipt = yield* left.rpc.SubmitThreadInput({ ...request, attachmentIds: [attachment.id] })
  const rightReceipt = yield* right.rpc.SubmitThreadInput({ ...request, text: 'other' })

  const final = (node: typeof left) =>
    node.detail(thread).pipe(
      Stream.filter((item) => item.status === 'Done'),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    )

  const completed = yield* final(left)
  const sibling = yield* final(right)

  const account = yield* left.rpc
    .UpdateThreadSettings({ id: thread, account: 'not-on-this-node' })
    .pipe(Effect.flip)

  const denied = yield* Effect.all([
    left.rpc.OpenTerminal({ id: thread }).pipe(Effect.mapError(workspaceFailure), Effect.flip),
    left.rpc
      .MakeDefaultAccount({ provider: 'Claude', account: 'local' })
      .pipe(Effect.mapError(workspaceFailure), Effect.flip),
  ])

  yield* desktop.close

  const running = yield* Effect.forEach(tunnels, (tunnel) => tunnel.child.isRunning)
  const remaining = yield* Effect.forEach(tunnels, (tunnel) => fs.exists(dirname(tunnel.path)))

  const exposed = desktop.frames.some(
    (frame) =>
      frame.includes(a.stored.ssh.knownHosts) ||
      frame.includes(a.socket) ||
      frame.includes(Redacted.value(a.stored.server.session)),
  )

  return {
    a: a.id,
    b: b.id,
    legacy,
    expired,
    obsolete,
    mismatch,
    listed,
    states,
    openedLegacy,
    before,
    offline: offline.reason,
    initial,
    detail,
    beforeDrop,
    other,
    retired: retired.reason,
    stale,
    retrying,
    fresh,
    latest,
    receipt,
    rightReceipt,
    completed,
    sibling,
    account,
    denied: denied.map((error) => error.reason),
    running,
    remaining,
    exposed,
  }
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await Effect.runPromise(
    scenario.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})

test('listing and subscribing never dial, queue a write, disclose a destination or renew a legacy pairing', () => {
  const { listed, a, b, legacy, mismatch, before, offline, states, openedLegacy, exposed } =
    observed

  expect(listed).toEqual([a, b, legacy, observed.expired, mismatch])
  expect(before).toEqual(['List'])
  expect(offline).toBe('Unavailable')
  expect(openedLegacy).toBe(0)
  expect(exposed).toBe(false)

  expect(states.filter((item) => item.id === legacy)).toEqual([
    { id: legacy, state: 'Connecting' },
    { id: legacy, state: 'Revalidate', reason: 'Pairing' },
  ])

  expect(states.filter((item) => item.id === observed.expired)).toEqual([
    { id: observed.expired, state: 'Connecting' },
    { id: observed.expired, state: 'Revalidate', reason: 'Pairing' },
  ])

  expect(states.filter((item) => item.id === mismatch)).toEqual([
    { id: mismatch, state: 'Connecting' },
    { id: mismatch, state: 'Revalidate', reason: 'EnvironmentMismatch' },
  ])
})

test('tunnel retirement rejects a delayed reply, retains projections and rebuilds both watches after proof', () => {
  const { a, states, initial, detail, stale, retrying, fresh, latest, retired } = observed

  expect(states.filter((item) => item.id === a).map((item) => item.state)).toEqual([
    'Connecting',
    'Online',
    'Reconnecting',
    'Online',
  ])

  expect(retired).toBe('Unavailable')
  expect(observed.obsolete).toMatchObject({ _tag: 'Failed', reason: 'Unavailable' })
  expect(initial.threads.map((item) => item.id)).toEqual([thread])
  expect(stale.reconnecting).toBe(true)
  expect(stale.threads).toEqual(initial.threads)
  expect(retrying.retrying).toBe(true)
  expect(fresh.reconnecting).toBeUndefined()
  expect(fresh.threads).toEqual(initial.threads)
  expect(latest.id).toBe(detail.id)
  expect(latest.retrying).toBeUndefined()
})

test('equal native IDs remain independent across HTTP, uploads, execution, live detail and disposal', () => {
  const {
    b,
    states,
    beforeDrop,
    other,
    completed,
    sibling,
    receipt,
    rightReceipt,
    running,
    remaining,
    denied,
  } = observed

  expect(states.filter((item) => item.id === b).map((item) => item.state)).toEqual([
    'Connecting',
    'Online',
  ])

  expect(beforeDrop.cwd).not.toBe(other.cwd)
  expect(receipt).toBe(InputId.make('same-input'))
  expect(rightReceipt).toBe(receipt)

  expect(completed.timeline).toMatchObject([
    { text: 'remote', attachments: [{ name: upload.name }] },
    { text: 'first' },
  ])

  expect(sibling.timeline).toMatchObject([{ text: 'other' }, { text: 'second' }])
  expect(denied).toEqual(['ReadOnly', 'ReadOnly'])
  expect(running).not.toContain(true)
  expect(remaining).not.toContain(true)
})

test('the provider on the selected node validates account IDs', () => {
  expect(observed.account).toMatchObject({ _tag: 'ThreadSettingsError', reason: 'InvalidAccount' })
})

test('disconnect retires one node, its pending read and late state even when the same ID returns', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'refresh-' })
      const directory = join(home, 'nodes')
      const registry = nodeRegistry(directory)
      const a = yield* register('first', directory)
      const b = yield* register('second', directory)
      const desktop = yield* bridge(directory)
      const { nodes, open, tunnels, states } = desktop
      const left = yield* open(a.id)
      const right = yield* open(b.id)

      yield* left.connect

      yield* right.connect

      desktop.hold()

      const read = yield* left.rpc
        .GetThread({ id: thread })
        .pipe(Effect.mapError(workspaceFailure), Effect.flip, Effect.forkScoped)

      const held = yield* desktop.held
      const old = desktop.sent.find((request) => request._tag === 'Command')

      const online = desktop.events.find(
        (event) => event._tag === 'State' && event.id === a.id && event.state === 'Online',
      )

      const first = tunnels[0]

      if (!old || !online || !first) {
        return yield* Effect.die('Missing node session')
      }

      nodes.disconnect(a.id)

      desktop.deliver(online)

      desktop.deliver(held)

      expect((yield* Fiber.join(read)).reason).toBe('Unavailable')
      expect(yield* Effect.promise(nodes.list)).toEqual([a.id, b.id])
      expect((yield* right.rpc.GetThread({ id: thread })).id).toBe(thread)

      yield* registry.remove(a.id)

      expect(yield* Effect.promise(nodes.list)).toEqual([b.id])

      yield* registry.add(a.stored)

      const reopened = yield* open(a.id)

      yield* reopened.connect

      expect(yield* first.child.isRunning).toBe(false)
      expect(yield* fs.exists(dirname(first.path))).toBe(false)

      desktop.deliver(online)

      desktop.replayControls(a.id)

      expect((yield* reopened.rpc.GetThread({ id: thread })).id).toBe(thread)
      expect(yield* desktop.replay(old)).toMatchObject({ _tag: 'Failed', reason: 'Unavailable' })
      expect(states.filter((item) => item.id === a.id && item.state === 'Online')).toHaveLength(2)
      expect(tunnels).toHaveLength(3)

      yield* registry.remove(a.id)

      yield* registry.add(a.stored)

      expect(yield* Effect.promise(nodes.list)).toEqual([b.id, a.id])

      expect(yield* Effect.forEach(tunnels, ({ child }) => child.isRunning)).toEqual([
        false,
        true,
        false,
      ])

      expect(states.filter((item) => item.id === b.id).map((item) => item.state)).toEqual([
        'Connecting',
        'Online',
      ])

      const connecting = nodes.connect(a.id)

      nodes.disconnect(a.id)

      yield* Effect.promise(() => connecting)

      expect(yield* Effect.promise(nodes.list)).toEqual([b.id, a.id])
      expect(states.at(-1)).toEqual({ id: a.id, state: 'Offline' })

      yield* desktop.close
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})

const projectScenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const server = yield* publishProject(true)
  const { database, home, id } = server
  const directory = join(home, 'nodes')
  const config = join(home, 'route')
  const { route } = yield* sshServerAt(database)

  yield* fs.writeFileString(config, JSON.stringify(route), { mode: 0o600 })

  yield* manageNodes(directory).add(id, config)

  const desktop = yield* bridge(directory)
  const { rpc, connect } = yield* desktop.open(id)

  yield* connect

  const select = Effect.promise(() => desktop.nodes.prepare(id, 'team', 'atlas'))
  const prepared = yield* select
  const reused = yield* select

  if (!('project' in prepared)) {
    return yield* Effect.die('Missing remote checkout')
  }

  const { remoteProject } = yield* rpc.GetProjectCheckout({ project: prepared.project })

  const request = {
    ...remoteStart,
    project: prepared.project,
    inputId: InputId.make('interrupted'),
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    text: 'Start',
  }

  const refused = yield* rpc
    .CreateThread({ ...request, checkout: { _tag: 'Current' } })
    .pipe(Effect.mapError(workspaceFailure), Effect.flip)

  const pending = yield* rpc.CreateThread(request).pipe(Effect.forkScoped)

  const reserved = yield* Deferred.await(server.dispatched)

  yield* Fiber.interrupt(pending)

  yield* desktop.cancelled

  const recovered = yield* rpc.GetRemoteThreadStart(request)

  yield* desktop.close

  yield* Deferred.succeed(server.finish, undefined)

  return {
    project: join(home, 'atlas'),
    prepared,
    remoteProject,
    reused,
    refused: refused.reason,
    reserved,
    recovered,
    tunnels: desktop.tunnels.length,
  }
})

describe.if(real)('project operations through desktop IPC', () => {
  let result: Effect.Success<typeof projectScenario>

  beforeAll(async () => {
    result = await Effect.runPromise(
      projectScenario.pipe(
        Effect.scoped,
        Effect.provide(BunServices.layer),
        Effect.timeout('30 seconds'),
      ),
    )
  })

  test('one tunnel prepares a repository and recovers an interrupted strict start without resending it', () => {
    expect(result.prepared).toEqual({ project: result.project })
    expect(result.reused).toEqual(result.prepared)
    expect(result.remoteProject).toEqual({ owner: 'team', name: 'atlas' })
    expect(result.refused).toBe('InvalidInput')
    expect(result.recovered).toBe(result.reserved)
    expect(result.tunnels).toBe(1)
  })
})
