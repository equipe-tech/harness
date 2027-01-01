import { expect, test } from 'bun:test'
import { basename, dirname, join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Clock, Deferred, Effect, Fiber, FileSystem } from 'effect'
import type { Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { serviceChange } from './service-change.ts'
import { ServiceError, userService } from './service-manager.ts'
import type { provisionManager } from './service-manager.ts'
import { provisionService } from './service-provision.ts'

type Manager = ReturnType<typeof provisionManager>

type Requirements = Scope.Scope | FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

const run = <A, E>(scenario: Effect.Effect<A, E, Requirements>) =>
  scenario.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die('No manager commands in a fixture')),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const rejected = Effect.fail(new ServiceError({ message: 'private manager output' }))

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const database = join(home, 'threads.sqlite')
  const executable = join(home, 'harness')
  const service = userService('linux', home, 1000, database, join(home, '.config'))
  const { file, render } = service
  const wants = join(dirname(file), 'default.target.wants', basename(file))
  const launch = { database, executable, home, entry: undefined, path: '/usr/bin', port: 9411 }
  const published = `${database}.server.json`
  const socket = join(home, 'server.sock')
  const owner = { pid: process.pid, socket, url: 'http://127.0.0.1:9411' }

  yield* fs.writeFileString(executable, 'native', { mode: 0o700 })

  const binary = yield* fs.stat(executable)
  const state = { loaded: false, pid: 0, invocation: '1'.repeat(32) }

  const status = () =>
    [
      `LoadState=${state.loaded ? 'loaded' : 'not-found'}`,
      `ActiveState=${state.pid ? 'active' : 'inactive'}`,
      `MainPID=${state.pid}`,
      `FragmentPath=${state.loaded ? file : ''}`,
      `UnitFileState=${state.loaded ? 'enabled' : ''}`,
      'DropInPaths=',
      'Job=',
      'NeedDaemonReload=no',
      `InvocationID=${state.pid ? state.invocation : ''}`,
    ].join('\n')

  const publish = fs.writeFileString(published, JSON.stringify(owner), { mode: 0o600 })

  const manager: Manager = {
    file,
    render,
    show: Effect.sync(status),
    matchesProgram: () => Effect.succeed(true),
    reload: Effect.gen(function* () {
      state.loaded = yield* fs.exists(file)
    }).pipe(Effect.orDie),
    start: Effect.gen(function* () {
      state.pid = process.pid

      yield* publish
    }).pipe(Effect.orDie),
  }

  const provision = (overrides: Partial<Manager> = {}) =>
    provisionService({ ...manager, ...overrides }, launch, binary)

  return {
    fs,
    database,
    executable,
    file,
    wants,
    state,
    manager,
    provision,
    published,
    home,
    publish,
  }
})

test('provisions the quiet native service for login and never claims an existing installation', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, database, executable, file, wants, provision } = yield* fixture

      yield* provision()

      const unit = yield* fs.readFileString(file)

      expect(unit).toContain(`ExecStart=:"${executable}" "server" "--quiet"`)
      expect(unit).toContain(`Environment="HARNESS_DATABASE=${database}"`)
      expect(yield* fs.readLink(wants)).toBe(file)
      expect((yield* fs.stat(database)).mode & 0o777).toBe(0o600)

      const second = yield* Effect.flip(provision({ start: Effect.die('Restarted the server') }))

      expect(second.rolledBack).toBe(false)
      expect(yield* fs.readFileString(file)).toBe(unit)
    }),
  )
})

test.each(['', '.server-owner', '.server.json', '-wal', '.session-key'])(
  'refuses an existing database or sidecar %s before a service mutation',
  async (suffix) => {
    await run(
      Effect.gen(function* () {
        const { fs, database, file, provision } = yield* fixture
        const path = `${database}${suffix}`

        yield* fs.writeFileString(path, 'prior installation')

        const failure = yield* Effect.flip(provision({ reload: Effect.die('Loaded the service') }))

        expect(failure._tag).toBe('ServiceProvisionError')
        expect(yield* fs.readFileString(path)).toBe('prior installation')
        expect(yield* fs.exists(file)).toBe(false)
      }),
    )
  },
)

test('refuses a dangling service lock and a registration through a symlink', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, database, provision, home } = yield* fixture
      const lock = `${database}.service-lock`
      const target = join(home, 'other')

      yield* fs.symlink(target, lock)

      expect((yield* Effect.flip(provision())).rolledBack).toBe(false)
      expect(yield* fs.exists(target)).toBe(false)

      yield* fs.remove(lock)

      yield* fs.symlink(home, join(home, '.config'))

      expect((yield* Effect.flip(provision())).rolledBack).toBe(false)
      expect(yield* fs.exists(join(home, 'systemd'))).toBe(false)
    }),
  )
})

test('refuses a live or inactive manager registration even without a local unit file', async () => {
  await run(
    Effect.gen(function* () {
      const { state, fs, database, file, provision } = yield* fixture

      state.loaded = true

      state.pid = process.pid

      expect((yield* Effect.flip(provision())).rolledBack).toBe(false)

      state.pid = 0

      expect((yield* Effect.flip(provision())).rolledBack).toBe(false)
      expect(yield* fs.exists(database)).toBe(false)
      expect(yield* fs.exists(file)).toBe(false)
    }),
  )
})

test('does not overwrite a unit that arrives between inspection and publication', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, database, file, provision } = yield* fixture

      const failure = yield* provision({ start: Effect.die('Launched a competing unit') }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          link: (from, to) =>
            fs
              .writeFileString(to, 'other service', { flag: 'wx' })
              .pipe(Effect.andThen(fs.link(from, to))),
        }),
        Effect.flip,
      )

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.readFileString(file)).toBe('other service')
      expect(yield* fs.exists(database)).toBe(false)
    }),
  )
})

test('does not adopt a database that appears while the manager is being checked', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, manager, database, file, provision } = yield* fixture

      const failure = yield* Effect.flip(
        provision({
          show: fs
            .writeFileString(database, 'user data', { flag: 'wx' })
            .pipe(Effect.ignore, Effect.andThen(manager.show)),
          start: Effect.die('Started on an existing database'),
        }),
      )

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.readFileString(database)).toBe('user data')
      expect(yield* fs.exists(file)).toBe(false)
    }),
  )
})

test('removes only the new registration and empty reservation on confirmed launch failure', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, database, file, wants, state, provision } = yield* fixture
      const failure = yield* Effect.flip(provision({ start: rejected }))

      expect(failure.rolledBack).toBe(true)
      expect(failure.message).not.toContain('private manager output')
      expect(state.loaded).toBe(false)
      expect(yield* fs.exists(file)).toBe(false)
      expect(yield* fs.exists(database)).toBe(false)
      expect(yield* fs.readDirectory(dirname(wants))).toEqual([])
    }),
  )
})

test('keeps a replacement registration and refuses to authorize deleting its executable', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, file, provision } = yield* fixture

      const failure = yield* Effect.flip(
        provision({
          start: Effect.gen(function* () {
            yield* fs.remove(file)

            yield* fs.writeFileString(file, 'replacement')
          }).pipe(Effect.orDie, Effect.andThen(rejected)),
        }),
      )

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.readFileString(file)).toBe('replacement')
    }),
  )
})

test('cancelling a pending launch excludes other service changes until rollback is done', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, database, file, provision } = yield* fixture
      const starting = yield* Deferred.make<void>()

      const pending = yield* provision({
        start: Deferred.succeed(starting, undefined).pipe(Effect.andThen(Effect.never)),
      }).pipe(Effect.forkChild)

      yield* Deferred.await(starting)

      const competing = serviceChange(database).change((mark) => mark)

      expect((yield* Effect.flip(competing))._tag).toBe('ServiceError')

      yield* Fiber.interrupt(pending)

      expect(yield* fs.exists(file)).toBe(false)
      expect(yield* fs.exists(database)).toBe(false)

      yield* competing
    }),
  )
})

test('bounds an unresponsive manager and reports unresolved rollback as uncertain', async () => {
  await run(
    Effect.gen(function* () {
      const clock = yield* TestClock.make()
      const { fs, file, provision } = yield* fixture
      const loading = yield* Deferred.make<void>()
      const unloading = yield* Deferred.make<void>()

      const reload = Effect.gen(function* () {
        const phase = (yield* fs.exists(file)) ? loading : unloading

        yield* Deferred.succeed(phase, undefined)

        yield* Effect.never
      }).pipe(Effect.orDie)

      const pending = yield* provision({ reload }).pipe(
        Effect.flip,
        Effect.provideService(Clock.Clock, clock),
        Effect.forkChild,
      )

      yield* Deferred.await(loading)

      yield* clock.adjust('45 seconds')

      yield* Deferred.await(unloading)

      yield* clock.adjust('15 seconds')

      const failure = yield* Fiber.join(pending)

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.exists(file)).toBe(false)
    }),
  )
})

test('a replaced systemd invocation cannot satisfy readiness or receive a stop request', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, home, state, published, provision } = yield* fixture

      const failure = yield* Effect.flip(
        provision({
          matchesProgram: () =>
            Effect.sync(() => {
              state.invocation = '2'.repeat(32)

              return true
            }),
        }),
      )

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.exists(published)).toBe(true)
      expect(yield* fs.exists(join(home, 'stop'))).toBe(false)
    }),
  )
})

test('cancellation after launch asks only the confirmed private socket to stop before rollback', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, file, state, home, manager, provision, published } = yield* fixture
      const checking = yield* Deferred.make<void>()
      const stop = join(home, 'stop')
      let checkingProgram = false

      const show = Effect.gen(function* () {
        if (checkingProgram && (yield* Deferred.succeed(checking, undefined))) {
          yield* Effect.never
        }

        if (state.pid > 0 && (yield* fs.exists(stop))) {
          yield* fs.remove(published)

          state.pid = 0
        }

        return yield* manager.show
      }).pipe(Effect.orDie)

      const pending = yield* provision({
        show,
        matchesProgram: () =>
          Effect.sync(() => {
            checkingProgram = true

            return true
          }),
      }).pipe(Effect.forkChild)

      yield* Deferred.await(checking)

      yield* Fiber.interrupt(pending)

      expect(yield* fs.exists(stop)).toBe(true)
      expect(yield* fs.exists(published)).toBe(false)
      expect(yield* fs.exists(file)).toBe(false)
      expect(state.loaded).toBe(false)
    }),
  )
})

test('a foreground server that claims the reservation before launch keeps its data and socket', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, file, home, database, manager, provision, publish, published } = yield* fixture

      const reload = Effect.gen(function* () {
        yield* manager.reload

        if (yield* fs.exists(file)) {
          yield* fs.writeFileString(database, 'foreground data')

          yield* publish
        }
      }).pipe(Effect.orDie)

      const failure = yield* Effect.flip(
        provision({ reload, start: Effect.die('Launched despite a foreground server') }),
      )

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.readFileString(database)).toBe('foreground data')
      expect(yield* fs.exists(published)).toBe(true)
      expect(yield* fs.exists(join(home, 'stop'))).toBe(false)
      expect(yield* fs.exists(file)).toBe(false)
    }),
  )
})

test('a loaded unit with a queued start is not a fresh service even with no PID', async () => {
  await run(
    Effect.gen(function* () {
      const { manager, provision, database, fs } = yield* fixture
      const show = manager.show.pipe(Effect.map((value) => value?.replace('Job=', 'Job=123')))

      const failure = yield* Effect.flip(provision({ show }))

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.exists(database)).toBe(false)
    }),
  )
})

test('a changed private socket cannot redirect rollback to another server', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, home, manager, provision, published } = yield* fixture
      const directory = join(home, 'replacement')
      const socket = join(directory, 'server.sock')
      const owner = { pid: process.pid, url: 'http://127.0.0.1:9411', socket }
      let launched = false

      yield* fs.makeDirectory(directory, { mode: 0o700 })

      const show = Effect.gen(function* () {
        if (launched) {
          yield* fs.writeFileString(published, JSON.stringify(owner))
        }

        return yield* manager.show
      }).pipe(Effect.orDie)

      const failure = yield* Effect.flip(
        provision({
          show,
          matchesProgram: () =>
            Effect.sync(() => {
              launched = true

              return true
            }),
        }),
      )

      expect(failure.rolledBack).toBe(false)
      expect(yield* fs.exists(join(directory, 'stop'))).toBe(false)
      expect(yield* fs.exists(join(home, 'stop'))).toBe(false)
    }),
  )
})
