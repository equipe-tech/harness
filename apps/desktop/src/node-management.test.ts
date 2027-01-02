import { beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { EnvironmentId } from '@harness/contracts/ids'
import { Effect, FileSystem, Option, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { startPublishedNode } from '../../server/src/environment-node.fixture.ts'
import { discoverNode } from './node-discovery.ts'
import { prepareNode } from './node-install.ts'
import { manageNodes } from './node-management.ts'
import { nodeStatus } from './node-monitor.ts'
import { sshServerAt } from './ssh-server.fixture.ts'

const real = process.env.HARNESS_TEST_SSHD === '1'

const command = (home: string, ...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const path = join(import.meta.dir, '../scripts/manage-nodes.ts')

    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ['--no-env-file', '--no-install', path, ...args], {
        env: { HOME: home, PATH: '/usr/bin:/bin' },
        detached: false,
        forceKillAfter: '2 seconds',
      }),
    )

    if (args[0] === 'connect') {
      const line = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter((text) => text.startsWith('Connected:')),
        Stream.runHead,
      )

      yield* child.kill({ killSignal: 'SIGINT' })

      return Option.getOrElse(line, () => 'No connection')
    }

    const { out, error, exit } = yield* Effect.all(
      {
        out: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        error: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        exit: child.exitCode,
      },
      { concurrency: 'unbounded' },
    )

    return exit === 0 ? out.trim() : `Error: ${error.trim()}`
  }).pipe(Effect.scoped)

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'managed-' })
  const database = join(home, 'threads.sqlite')
  const config = join(home, 'route')
  const invoke = (...args: ReadonlyArray<string>) => command(home, ...args)
  const key = crypto.getRandomValues(new Uint8Array(32))
  const first = yield* startPublishedNode(database, key)
  const { id } = first
  const { route, correct, changed } = yield* sshServerAt(database)

  yield* fs.writeFileString(config, JSON.stringify(route), { mode: 0o600 })

  const saved = manageNodes(join(home, '.harness', 'nodes'))

  return { id, route, correct, changed, config, invoke, key, database, first, fs, saved, home }
})

const enrollment = Effect.gen(function* () {
  const { id, saved, invoke, route, home, config } = yield* fixture
  const before = JSON.stringify(yield* saved.list)
  const probe = yield* invoke('probe', config)
  const existing = JSON.stringify(yield* prepareNode(route, join(home, 'absent')))
  const prepared = yield* invoke('install', config, join(home, 'absent'), '--start-service')

  const refused = (yield* Effect.flip(discoverNode(route, EnvironmentId.make(crypto.randomUUID()))))
    .reason

  const added = yield* invoke('add', id, config)
  const listed = JSON.stringify(yield* saved.list)
  const live = yield* invoke('connect', id)
  const reported = yield* invoke('status', id)

  const removed = yield* invoke('remove', id)
  const forgotten = (yield* Effect.flip(saved.connect(id, nodeStatus))).reason
  const serving = JSON.stringify((yield* discoverNode(route)).environment)

  return {
    id,
    before,
    probe,
    existing,
    prepared,
    refused,
    added,
    listed,
    live,
    reported,
    removed,
    forgotten,
    serving,
  }
})

const restart = Effect.gen(function* () {
  const { id, route, correct, changed, config, key, database, first, fs, saved, home } =
    yield* fixture

  const probe = JSON.stringify(yield* saved.add(id, config))

  yield* first.close

  const second = yield* startPublishedNode(database, key)
  const stale = (yield* Effect.flip(saved.connect(id, nodeStatus))).reason
  const refreshed = JSON.stringify(yield* saved.update(id, 'refresh'))
  const status = JSON.stringify(yield* saved.connect(id, nodeStatus))

  yield* fs.writeFileString(route.knownHosts, changed)

  const host = (yield* Effect.flip(saved.update(id, 'renew'))).reason

  yield* fs.writeFileString(route.knownHosts, correct)

  const other = join(home, 'other.sqlite')
  const sibling = yield* startPublishedNode(other, key)
  const secondRoute = yield* sshServerAt(other)
  const alternate = join(home, 'alternate')

  yield* fs.writeFileString(alternate, JSON.stringify(secondRoute.route), { mode: 0o600 })

  const mismatch = (yield* Effect.flip(saved.update(id, 'renew', alternate))).reason

  yield* saved.add(sibling.id, alternate)

  const both = yield* Effect.all(
    [saved.connect(id, nodeStatus), saved.connect(sibling.id, nodeStatus)],
    { concurrency: 'unbounded' },
  )

  yield* second.close

  const replacement = yield* startPublishedNode(
    database,
    crypto.getRandomValues(new Uint8Array(32)),
  )

  const rejected = (yield* Effect.flip(saved.update(id, 'refresh'))).reason
  const renewed = JSON.stringify(yield* saved.update(id, 'renew'))
  const verified = JSON.stringify(yield* saved.connect(id, nodeStatus))

  yield* saved.remove(id)

  const after = yield* saved.list

  return {
    probe,
    stale,
    refreshed,
    status,
    host,
    mismatch,
    both,
    rejected,
    renewed,
    verified,
    after,
    sibling: sibling.id,
    restarted: second.state.socket !== first.state.socket && replacement.id === id,
  }
})

const run = <A, E>(scenario: Effect.Effect<A, E, Effect.Services<typeof fixture>>) =>
  Effect.runPromise(
    scenario.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )

const status = { mode: 'Foreground', startup: 'Disabled', activeRuns: 0 } as const

describe.if(real)('node management command', () => {
  let observed: Effect.Success<typeof enrollment>

  beforeAll(async () => {
    observed = await run(enrollment)
  })

  test('inspects an existing server without installing and lists only the paired descriptor', () => {
    const descriptor = {
      id: observed.id,
      protocol: 1,
      capabilities: { commands: true, uploads: true, live: true },
    }

    expect(observed.before).toBe('{"default":"local","nodes":[]}')
    expect(observed.probe).toBe(JSON.stringify(descriptor))
    expect(observed.existing).toBe(JSON.stringify({ installed: false, environment: descriptor }))
    expect(observed.refused).toBe('EnvironmentMismatch')
    expect(observed.added).toBe(JSON.stringify(descriptor))
    expect(observed.listed).toBe(JSON.stringify({ default: 'local', nodes: [descriptor] }))
    expect(observed.live).toBe('Connected: 0 threads')
  })

  test('reports that lingering is off without claiming what it could not verify', () => {
    expect(JSON.parse(observed.prepared)).toMatchObject({
      installed: false,
      expected: { afterLogout: 'Unknown', afterReboot: 'Unknown' },
      actions: [expect.any(String), expect.stringContaining('loginctl enable-linger')],
    })

    expect(JSON.parse(observed.reported)).toMatchObject({
      mode: 'Foreground',
      startup: 'Disabled',
      activeRuns: 0,
      expected: { afterLogout: 'Unknown', afterReboot: 'DoesNotStart' },
    })
  })

  test('forgetting the registration does not stop the node', () => {
    expect(observed.removed).toBe(JSON.stringify({ removed: observed.id }))
    expect(observed.forgotten).toBe('NotFound')
    expect(observed.serving).toBe(observed.probe)
  })
})

describe.if(real)('registered connections', () => {
  let observed: Effect.Success<typeof restart>

  beforeAll(async () => {
    observed = await run(restart)
  })

  test('refreshes a changed socket using the saved session and requires explicit renewal after key rotation', () => {
    expect(observed.restarted).toBe(true)
    expect(observed.stale).toBe('Unavailable')
    expect(observed.refreshed).toBe(observed.probe)
    expect(observed.status).toBe(JSON.stringify(status))
    expect(observed.rejected).toBe('EnvironmentMismatch')
    expect(observed.renewed).toBe(observed.probe)
    expect(observed.verified).toBe(JSON.stringify(status))
  })

  test('refuses a different host or database and forgets one node without stopping either server', () => {
    expect(observed.host).toBe('HostKey')
    expect(observed.mismatch).toBe('EnvironmentMismatch')
    expect(observed.both).toEqual([status, status])
    expect(observed.after.nodes.map(({ id }) => id)).toEqual([observed.sibling])
  })
})
