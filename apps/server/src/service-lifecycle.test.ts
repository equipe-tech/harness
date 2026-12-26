import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Option } from 'effect'

import { readServerState } from './local-connection.ts'
import { manageService, needsServiceUpgrade } from './service-lifecycle.ts'
import type { ServiceOperation } from './service-lifecycle.ts'
import { userService } from './service-manager.ts'

const agentLoop = join(import.meta.dir, '../../../packages/agent-loop/src')

const serverFiles = {
  'harness.js': join(import.meta.dir, '../../cli/src/main.ts'),
  'database-worker.ts': join(agentLoop, 'database-worker.ts'),
  'cell-worker.ts': join(agentLoop, 'cell-worker.ts'),
}

const bundleServer = (outdir: string) =>
  Effect.promise(() =>
    Promise.all(
      Object.entries(serverFiles).map(([naming, entrypoint]) =>
        Bun.build({ entrypoints: [entrypoint], outdir, target: 'bun', naming }),
      ),
    ),
  )

const lifecycle = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const database = join(home, 'project & tests.sqlite')
  const env = { HOME: home, HARNESS_DATABASE: database, HARNESS_PORT: '0', PATH: '/usr/bin:/bin' }

  const agent = userService('darwin', home, 123, database, home)
  const entry = join(home, 'harness.js')

  yield* bundleServer(home)

  const launch = () =>
    Bun.spawn({
      cmd: [
        'python3',
        '-I',
        '-c',
        `import os, plistlib, sys
with open(sys.argv[1], 'rb') as file:
    agent = plistlib.load(file)
args = agent['ProgramArguments']
os.execve(args[0], args, agent['EnvironmentVariables'])`,
        agent.file,
      ],
      cwd: home,
      stdout: 'pipe',
      stderr: 'pipe',
    })

  let enabled = false
  let child: ReturnType<typeof launch> | undefined
  const output = new Array<string>()

  const stop = async () => {
    if (child) {
      child.kill('SIGTERM')

      await child.exited

      output.push(await child.stdout.text(), await child.stderr.text())

      child = undefined
    }
  }

  yield* Effect.addFinalizer(() => Effect.promise(stop))

  const manager = {
    ...agent,
    ready: Effect.void,
    matchesProgram: () => Effect.succeed(true),
    enable: Effect.sync(() => {
      enabled = true
    }),
    inspect: Effect.sync(() => ({
      loaded: child !== undefined,
      pid: child?.exitCode === null ? child.pid : 0,
    })),
    unload: Effect.promise(stop),
    start: Effect.sync(() => {
      if (child) {
        throw new Error('Attempted to replace a live process')
      }

      child = launch()
    }),
    stop: Effect.promise(stop),
  }

  const run = (action: ServiceOperation, service = manager) =>
    manageService(
      action,
      database,
      service,
      action === 'install' ? { entry, socket: '' } : undefined,
    ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))

  yield* run('install')

  const installedAtLogin = enabled
  const original = child?.pid
  const publishedPid = Option.getOrThrow(yield* readServerState(database)).pid
  const file = yield* fs.readFileString(manager.file)
  const initialFile = yield* fs.stat(manager.file)

  yield* run('install')

  const reused = child?.pid
  const other = { ...manager, inspect: Effect.succeed({ loaded: false, pid: 0 }) }
  const conflict = yield* Effect.flip(run('restart', other))
  const afterConflict = child?.pid
  const starting = Option.getOrThrow(yield* readServerState(database))
  const state = `${database}.server.json`
  const hidden = `${state}.pending`

  yield* fs.rename(state, hidden)

  const pending = yield* Effect.result(
    run('install', {
      ...manager,
      stop: Effect.die('Stopped a service before publication'),
    }),
  )

  const pendingFile = yield* fs.stat(manager.file)

  yield* fs.rename(hidden, state)

  const resuming = yield* Deferred.make<void>()
  const launchAllowed = yield* Deferred.make<void>()

  const slow = {
    ...manager,
    resume: Effect.gen(function* () {
      yield* manager.stop

      yield* Deferred.succeed(resuming, undefined)

      yield* Deferred.await(launchAllowed)

      yield* manager.start
    }),
  }

  const waiting = yield* manageService('restart', database, slow, {
    entry,
    socket: starting.socket,
  }).pipe(Effect.forkChild)

  yield* Deferred.await(resuming)

  const quit = yield* Fiber.interrupt(waiting).pipe(Effect.forkChild({ startImmediately: true }))

  yield* Deferred.succeed(launchAllowed, undefined)

  yield* Fiber.join(quit)

  const launched = (yield* manager.inspect).pid

  yield* run('restart')

  const relaunched = child?.pid
  const installed = Option.getOrThrow(yield* readServerState(database))

  const mismatch = yield* manageService(
    'restart',
    database,
    { ...manager, resume: Effect.andThen(manager.stop, manager.start) },
    { entry, socket: installed.socket, upgradeBuild: 'expected-build' },
  ).pipe(Effect.flip)

  const replacement = Option.getOrThrow(yield* readServerState(database))

  enabled = false

  yield* run('restart')

  const restarted = child?.pid

  const stale = yield* Effect.flip(
    manageService('uninstall', database, manager, { entry: Bun.main, socket: '/old/server.sock' }),
  )

  const afterStaleRequest = child?.pid

  const owner = Option.getOrThrow(yield* readServerState(database))
  const target = { entry, socket: owner.socket }

  const upgrade = (service = manager, connection = target) =>
    needsServiceUpgrade(database, service, connection, 'new-build')

  const legacy = yield* upgrade()
  const differentOwner = yield* upgrade(other)

  const differentProgram = yield* upgrade({
    ...manager,
    matchesProgram: () => Effect.succeed(false),
  })

  const differentEntry = yield* upgrade(manager, { ...target, entry: '/another/server.js' })

  const previousSocket = yield* upgrade(manager, { ...target, socket: '/previous/server.sock' })

  const publish = (desktopBuild: string) =>
    fs.writeFileString(state, JSON.stringify({ ...owner, desktopBuild }))

  yield* publish('old-build')

  const outdated = yield* upgrade()

  const changed = yield* manageService(
    'restart',
    database,
    {
      ...manager,
      matchesProgram: () => Effect.succeed(false),
      resume: Effect.die('Restarted a different program'),
    },
    { ...target, upgradeBuild: 'new-build' },
  ).pipe(Effect.flip)

  const preserved = Option.getOrThrow(yield* readServerState(database)).pid === owner.pid

  yield* publish('new-build')

  const current = yield* upgrade()
  let first = true

  const replacing = {
    ...manager,
    inspect: Effect.sync(() => {
      const pid = first ? owner.pid : owner.pid + 1

      first = false

      return { loaded: true, pid }
    }),
  }

  const replaced = yield* Effect.flip(manageService('uninstall', database, replacing, target))

  const competing = run('restart').pipe(
    Effect.provide(BunServices.layer),
    Effect.flip,
    Effect.orDie,
  )

  const accepted = yield* Deferred.make<void>()
  const complete = yield* Deferred.make<void>()
  let blocked = false

  const confirmed = {
    ...manager,
    stop: Effect.die('A desktop action must not stop the job by name'),
    unload: Effect.gen(function* () {
      blocked = (yield* competing)._tag === 'ServiceError'

      yield* manager.unload

      yield* Deferred.succeed(accepted, undefined)

      yield* Deferred.await(complete)
    }),
  }

  const uninstall = yield* manageService('uninstall', database, confirmed, target).pipe(
    Effect.forkChild,
  )

  yield* Deferred.await(accepted)

  const shutdown = yield* Fiber.interrupt(uninstall).pipe(
    Effect.forkChild({ startImmediately: true }),
  )

  yield* Deferred.succeed(complete, undefined)

  yield* Fiber.join(shutdown)

  return {
    file,
    upgrades: {
      legacy,
      differentOwner,
      differentProgram,
      differentEntry,
      previousSocket,
      outdated,
      current,
    },
    launched,
    relaunched,
    pending: pending._tag,
    sameRegistration: Option.getOrThrow(pendingFile.ino) === Option.getOrThrow(initialFile.ino),
    refusedUpgrade: changed._tag,
    preserved,
    replaced: replaced._tag,
    blocked,
    installedAtLogin,
    mismatch: mismatch._tag,
    replacement: replacement.pid,
    restartedAtLogin: enabled,
    original,
    publishedPid,
    reused,
    conflict: conflict._tag,
    afterConflict,
    restarted,
    afterStaleRequest,
    stale: stale._tag,
    output: output.join(''),
    registered: yield* fs.exists(manager.file),
    published: yield* fs.exists(`${database}.server.json`),
    retained: yield* fs.exists(database),
  }
})

let observed: Effect.Success<typeof lifecycle>

beforeAll(async () => {
  observed = await Effect.runPromise(
    lifecycle.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})

test('only a legacy or outdated service from this installation needs a restart before pairing', () => {
  expect(observed.upgrades).toEqual({
    legacy: true,
    outdated: true,
    current: false,
    differentOwner: false,
    differentProgram: false,
    differentEntry: false,
    previousSocket: false,
  })
})

test('an upgrade refuses a changed launch command without stopping the approved socket owner', () => {
  expect(observed.refusedUpgrade).toBe('ServiceError')
  expect(observed.preserved).toBe(true)
})

test('install reuses its server and restart refuses a different owner', () => {
  expect(observed.original).toBeGreaterThan(0)
  expect(observed.original).toBe(observed.publishedPid)
  expect(observed.reused).toBe(observed.original)
  expect(observed.conflict).toBe('ServiceError')
  expect(observed.afterConflict).toBe(observed.original)
  expect(observed.restarted).not.toBe(observed.original)
  expect(observed.restarted).not.toBe(observed.replacement)
})

test('install reports a pending start without rewriting the registration or stopping the job', () => {
  expect(observed.pending).toBe('Failure')
  expect(observed.sameRegistration).toBe(true)
})

test('quitting during resume finishes the launch before releasing the lock for another restart', () => {
  expect(observed.launched).toBeGreaterThan(0)
  expect(observed.launched).not.toBe(observed.original)
  expect(observed.relaunched).toBeGreaterThan(0)
  expect(observed.relaunched).not.toBe(observed.launched)
})

test('a new service PID without the approved build cannot complete an upgrade', () => {
  expect(observed.replacement).not.toBe(observed.original)
  expect(observed.mismatch).toBe('ServiceError')
})

test('only install opts into startup at login, even if restart finds it disabled', () => {
  expect(observed.installedAtLogin).toBe(true)
  expect(observed.restartedAtLogin).toBe(false)
})

test('a desktop confirmation for a previous socket cannot uninstall a replacement', () => {
  expect(observed.stale).toBe('ServiceError')
  expect(observed.afterStaleRequest).toBe(observed.restarted)
})

test('desktop uninstall rejects PID replacement, targets its socket and excludes competing restart', () => {
  expect(observed.replaced).toBe('ServiceError')
  expect(observed.blocked).toBe(true)
})

test('desktop shutdown after the stop still removes the registration and keeps the database', () => {
  expect(observed.output).toBe('')
  expect(observed.file).toContain('project &amp; tests.sqlite</string>')
  expect(observed.file).toContain('<string>--quiet</string>')
  expect(observed.registered).toBe(false)
  expect(observed.published).toBe(false)
  expect(observed.retained).toBe(true)
})
