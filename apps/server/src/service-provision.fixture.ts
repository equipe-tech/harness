import { basename, dirname, join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'
import type { Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { ServiceError, userService } from './service-manager.ts'
import type { provisionManager } from './service-manager.ts'
import { provisionService } from './service-provision.ts'

type Manager = ReturnType<typeof provisionManager>

type Requirements = Scope.Scope | FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

export const run = <A, E>(scenario: Effect.Effect<A, E, Requirements>) =>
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

export const rejected = Effect.fail(new ServiceError({ message: 'private manager output' }))

export const fixture = Effect.gen(function* () {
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
    service,
    status,
    state,
    manager,
    provision,
    published,
    home,
    publish,
  }
})
