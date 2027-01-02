import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { EnvironmentId } from '@harness/contracts/ids'
import { workspaceEnvironment } from '@harness/contracts/workspace-environment'
import { Clock, Deferred, Effect, Fiber, FileSystem, Option, Redacted } from 'effect'
import type { Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { manageNodes } from './node-management.ts'
import { clockWith } from './node-outage.fixture.ts'
import { nodeRegistry, NodeRegistryError } from './node-registry.ts'

const run = <A, E>(scenario: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  scenario.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const first = EnvironmentId.make('11111111-1111-4111-8111-111111111111')
const second = EnvironmentId.make('22222222-2222-4222-8222-222222222222')
const token = `1700000000000.v1.${'a'.repeat(43)}`

const destination = (id: EnvironmentId, host = 'node.example.org') => ({
  ssh: { host, user: 'client', port: 22, identityFile: '/tmp/key', knownHosts: '/tmp/hosts' },
  server: {
    environment: workspaceEnvironment(id),
    port: 8080,
    socket: '/tmp/node/server.sock',
    session: Redacted.make(token),
  },
})

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'harness-nodes-' })
  const directory = join(root, 'profile', 'nodes')
  const file = join(directory, 'nodes.sqlite')

  return { fs, root, directory, file, registry: nodeRegistry(directory) }
})

test('a saved browser pairing remains readable but requires renewal before project commands', () =>
  run(
    Effect.gen(function* () {
      const { directory, registry } = yield* fixture
      const saved = destination(first)
      const nodes = manageNodes(directory)

      yield* registry.add(saved)

      const error = yield* nodes.projects(first, Effect.die('Unexpected command')).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die('Unexpected SSH connection')),
        ),
        Effect.flip,
      )

      expect(error.reason).toBe('Pairing')
      expect((yield* nodes.list).nodes).toEqual([saved.server.environment])
    }),
  ))

test('persists independent IDs on one route and lists only their environments', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, directory, file, registry } = yield* fixture
      const a = destination(first)
      const b = destination(second)

      expect(yield* registry.list).toEqual([])
      expect(yield* fs.exists(directory)).toBe(false)

      yield* registry.add(a)

      yield* registry.add(b)

      expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o700)
      expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600)

      const reopened = nodeRegistry(directory)
      const duplicate = yield* Effect.flip(reopened.add(destination(first, 'other.example.org')))

      expect(duplicate.reason).toBe('Duplicate')
      expect(yield* reopened.list).toEqual([a.server.environment, b.server.environment])

      const saved = yield* reopened.get(first)

      expect(saved.ssh).toEqual(a.ssh)
      expect(Redacted.value(saved.server.session)).toBe(token)
      expect(JSON.stringify(saved)).not.toContain(token)

      yield* reopened.remove(first)

      expect((yield* Effect.flip(registry.get(first))).reason).toBe('NotFound')
      expect(yield* registry.list).toEqual([b.server.environment])
    }),
  )
})

test('the registry reopens even if the publisher never cleans its staging directory', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, directory, file, registry } = yield* fixture
      const original = destination(first)

      yield* registry.add(original).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          makeTempDirectoryScoped: fs.makeTempDirectory,
        }),
      )

      const reopened = nodeRegistry(directory)

      expect((yield* fs.stat(file)).nlink).toEqual(Option.some(1n))
      expect(yield* reopened.list).toEqual([original.server.environment])
    }),
  )
})

test('a publisher that started first cannot replace a registry that won the race', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, directory, registry } = yield* fixture
      const earlier = destination(first)
      const winner = destination(second)

      const arrive = registry
        .add(winner)
        .pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.orDie)

      yield* registry.add(earlier).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          makeTempDirectoryScoped: (options) =>
            fs.makeTempDirectoryScoped(options).pipe(Effect.tap(() => arrive)),
        }),
      )

      expect(yield* nodeRegistry(directory).list).toEqual([
        winner.server.environment,
        earlier.server.environment,
      ])
    }),
  )
})

test('a concurrent first registration reserves each ID only once', async () => {
  await run(
    Effect.gen(function* () {
      const { directory, registry } = yield* fixture

      const register = () =>
        nodeRegistry(directory)
          .add(destination(first))
          .pipe(Effect.match({ onSuccess: () => 'Added', onFailure: ({ reason }) => reason }))

      const results = yield* Effect.all([register(), register()], { concurrency: 'unbounded' })

      expect(results.toSorted()).toEqual(['Added', 'Duplicate'])
      expect(yield* registry.list).toEqual([destination(first).server.environment])
    }),
  )
})

test('only one same-ID replacement commits from a shared snapshot', async () => {
  await run(
    Effect.gen(function* () {
      const { directory, registry } = yield* fixture

      yield* registry.add(destination(first))

      const previous = yield* registry.get(first)
      const mismatch = yield* Effect.flip(registry.replace(previous, destination(second)))

      expect(mismatch.reason).toBe('EnvironmentMismatch')

      const replace = (host: string) =>
        nodeRegistry(directory)
          .replace(previous, destination(first, host))
          .pipe(Effect.match({ onSuccess: () => host, onFailure: ({ reason }) => reason }))

      const outcomes = yield* Effect.all([replace('east'), replace('west')], {
        concurrency: 'unbounded',
      })

      const current = yield* registry.get(first)

      expect(['east', 'west']).toContain(current.ssh.host)
      expect(outcomes.toSorted()).toEqual(['Conflict', current.ssh.host])
      expect(yield* registry.list).toEqual([previous.server.environment])
    }),
  )
})

test('a replacement waits for another writer without holding up the rest of the process', () =>
  run(
    Effect.gen(function* () {
      const { file, registry } = yield* fixture

      yield* registry.add(destination(first))

      const previous = yield* registry.get(first)
      const waiting = yield* Deferred.make<void>()
      const committed = yield* Deferred.make<void>()

      using writer = new Database(file)

      writer.run('BEGIN IMMEDIATE')

      const replacement = yield* registry.replace(previous, destination(first, 'moved')).pipe(
        Effect.provideService(
          Clock.Clock,
          clockWith(yield* Clock.Clock, {
            sleep: () =>
              Effect.andThen(Deferred.succeed(waiting, undefined), Deferred.await(committed)),
          }),
        ),
        Effect.forkScoped,
      )

      yield* Effect.raceFirst(Deferred.await(waiting), Fiber.join(replacement))

      writer.run('COMMIT')

      yield* Deferred.succeed(committed, undefined)

      yield* Fiber.join(replacement)

      expect((yield* registry.get(first)).ssh.host).toBe('moved')
    }),
  ))

test('a delayed reply cannot revive or replace an identical forgotten and re-added pairing', async () => {
  await run(
    Effect.gen(function* () {
      const { registry } = yield* fixture
      const original = destination(first)

      yield* registry.add(original)

      const previous = yield* registry.get(first)

      const late = registry
        .replace(previous, destination(first, 'late'))
        .pipe(Effect.match({ onSuccess: () => 'Replaced', onFailure: ({ reason }) => reason }))

      yield* registry.remove(first)

      expect(yield* late).toBe('Conflict')

      yield* registry.add(original)

      expect(yield* late).toBe('Conflict')
      expect((yield* registry.get(first)).ssh).toEqual(original.ssh)
    }),
  )
})

test('add and replace round-trip records larger than a private configuration file', async () => {
  await run(
    Effect.gen(function* () {
      const { registry } = yield* fixture
      const original = destination(first)
      const path = `/tmp/${'directory/'.repeat(190)}`
      const ssh = { ...original.ssh, identityFile: `${path}key`, knownHosts: `${path}hosts` }

      yield* registry.add({ ...original, ssh })

      const saved = yield* registry.get(first)

      expect(saved.ssh).toEqual(ssh)

      const session = Redacted.make(`1700000000001.v1.${'b'.repeat(43)}`)

      yield* registry.replace(saved, { ssh, server: { ...saved.server, session } })

      expect(Redacted.value((yield* registry.get(first)).server.session)).toBe(
        Redacted.value(session),
      )
    }),
  )
})

test('a rejected write preserves the last pairing without publishing credentials', async () => {
  await run(
    Effect.gen(function* () {
      const { registry } = yield* fixture
      const valid = destination(first)

      yield* registry.add(valid)

      const previous = yield* registry.get(first)
      const invalid = { ...valid, server: { ...valid.server, socket: '/invalid' } }
      const error = yield* Effect.flip(registry.replace(previous, invalid))

      expect(error).toBeInstanceOf(NodeRegistryError)
      expect(error.reason).toBe('InvalidDestination')
      expect(JSON.stringify(error)).not.toContain(token)
      expect((yield* registry.get(first)).revision).toBe(previous.revision)
    }),
  )
})

test('rejects noncanonical paths, symlink ancestors and directories accessible by others', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, directory, registry } = yield* fixture
      const alias = join(root, 'alias')

      expect((yield* Effect.flip(nodeRegistry('nodes').list)).reason).toBe('Unsafe')
      expect((yield* Effect.flip(nodeRegistry(`${root}/../nodes`).list)).reason).toBe('Unsafe')

      yield* fs.symlink(root, alias)

      const linked = nodeRegistry(join(alias, 'profile', 'nodes'))

      expect((yield* Effect.flip(linked.add(destination(first)))).reason).toBe('Unsafe')
      expect(yield* fs.exists(directory)).toBe(false)

      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

      yield* fs.chmod(directory, 0o755)

      expect((yield* Effect.flip(registry.add(destination(first)))).reason).toBe('Unsafe')
      expect(yield* fs.readDirectory(directory)).toEqual([])
    }),
  )
})

test('rejects public or linked database files and companion files before use', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, root, file, registry } = yield* fixture
      const original = join(root, 'saved')

      yield* registry.add(destination(first))

      yield* fs.chmod(file, 0o644)

      expect((yield* Effect.flip(registry.get(first))).reason).toBe('Unsafe')

      yield* fs.chmod(file, 0o600)

      yield* fs.symlink(original, file + '-journal')

      expect((yield* Effect.flip(registry.remove(first))).reason).toBe('Unsafe')

      yield* fs.remove(file + '-journal')

      yield* fs.link(file, original)

      expect((yield* Effect.flip(registry.list)).reason).toBe('Unsafe')

      yield* fs.remove(original)

      yield* fs.rename(file, original)

      yield* fs.symlink(original, file)

      expect((yield* Effect.flip(registry.list)).reason).toBe('Unsafe')
    }),
  )
})

test('rejects an unexpected field in a private pairing without returning the record', async () => {
  await run(
    Effect.gen(function* () {
      const { file, registry } = yield* fixture

      yield* registry.add(destination(first))

      using db = new Database(file)

      db.run("UPDATE nodes SET entry = json_set(entry, '$.server.extra', 1)")

      const failure = yield* Effect.flip(registry.get(first))

      expect(failure.reason).toBe('Corrupt')
      expect(JSON.stringify(failure)).not.toContain(token)
      expect((yield* Effect.flip(registry.remove(first))).reason).toBe('Corrupt')
    }),
  )
})

test('does not initialize over an orphaned journal', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, directory, file, registry } = yield* fixture

      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

      yield* fs.writeFileString(file + '-journal', 'orphaned', { mode: 0o600 })

      const result = yield* registry
        .add(destination(first))
        .pipe(Effect.match({ onSuccess: () => 'Added', onFailure: ({ reason }) => reason }))

      expect(result).toBe('Corrupt')
      expect(yield* fs.exists(file)).toBe(false)
    }),
  )
})

test('rejects corrupt storage and records bound to a different ID', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, file, registry } = yield* fixture

      yield* registry.add(destination(first))

      {
        using db = new Database(file)

        db.run('UPDATE nodes SET id = ?', [second])
      }

      expect((yield* Effect.flip(registry.get(second))).reason).toBe('Corrupt')
      expect((yield* Effect.flip(registry.list)).reason).toBe('Corrupt')

      yield* fs.writeFileString(file, 'not a registry')

      expect((yield* Effect.flip(registry.add(destination(first)))).reason).toBe('Corrupt')
      expect(yield* fs.readFileString(file)).toBe('not a registry')
    }),
  )
})
