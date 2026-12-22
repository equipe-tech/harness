import { delimiter, dirname, isAbsolute, join } from 'node:path'

import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { Config, Data, Effect, Fiber, FileSystem, Option, Schedule } from 'effect'

import { localDatabase, readServerState } from './local-connection.ts'
import { desktopBuild, serverPort } from './local-server.ts'
import { desktopPrograms, registration, ServiceError } from './service-manager.ts'
import type { userService } from './service-manager.ts'
import { prepareRegistration } from './service-registration.ts'
import { stopConfirmedService } from './service-stop.ts'

export type ServiceOperation = 'install' | 'status' | 'restart' | 'uninstall'

type Manager = ReturnType<typeof userService>

const installFile = Effect.fnUntraced(function* (
  manager: Manager,
  database: string,
  entry: string,
) {
  const fs = yield* FileSystem.FileSystem
  const directory = dirname(manager.file)
  const path = yield* Config.String('PATH')
  const port = yield* serverPort

  const launch = {
    home: manager.home,
    executable: process.execPath,
    entry: Bun.isStandaloneExecutable ? undefined : entry,
    path: path.split(delimiter).filter(isAbsolute).join(delimiter),
    database,
    port,
  }

  if (!launch.path || Object.values(launch).some((value) => /\p{Cc}/u.test(String(value)))) {
    return yield* new ServiceError({ message: 'Invalid path for the Harness service.' })
  }

  const temporary = yield* fs.makeTempDirectoryScoped({ directory })
  const draft = join(temporary, 'service')

  yield* fs.writeFileString(draft, manager.render(launch), { mode: 0o600 })

  yield* fs.rename(draft, manager.file)
}, Effect.scoped)

class Starting extends Data.TaggedError('Starting') {}

const waitForServer = (manager: Manager, database: string, previous: number) =>
  Effect.gen(function* () {
    const state = yield* readServerState(database)

    if (Option.isSome(state) && state.value.pid !== previous) {
      const { pid } = yield* manager.inspect

      if (pid === state.value.pid) {
        return state.value
      }
    }

    return yield* new Starting()
  }).pipe(
    Effect.retry({
      while: (error) => error._tag === 'Starting',
      schedule: Schedule.spaced('150 millis'),
      times: 100,
    }),
    Effect.mapError((error) =>
      error._tag === 'Starting'
        ? new ServiceError({
            message: 'Could not confirm startup. Check harness service status and the server port.',
          })
        : error,
    ),
  )

const describe = (pid: number, url: URL) => `Harness service running at ${url} (pid ${pid}).`

type DesktopTarget = {
  readonly entry: string
  readonly socket: string
  readonly upgradeBuild?: string
}

const inspectService = Effect.fnUntraced(function* (
  database: string,
  manager: Manager,
  socket?: string,
) {
  const fs = yield* FileSystem.FileSystem
  const installed = yield* fs.exists(manager.file)
  const current = installed ? yield* manager.inspect : { loaded: false, pid: 0 }
  const owner = Option.getOrUndefined(yield* readServerState(database))

  if (
    socket !== undefined &&
    (!installed || owner?.socket !== socket || owner.pid !== current.pid)
  ) {
    return yield* new ServiceError({
      message: 'The service changed. Reopen Harness and try again.',
    })
  }

  return { ...current, installed, owner }
})

export const needsServiceUpgrade = Effect.fnUntraced(function* (
  database: string,
  manager: Manager,
  target: DesktopTarget,
  build: string,
  programs: ReturnType<typeof desktopPrograms> = desktopPrograms(
    process.execPath,
    target.entry,
    Bun.isStandaloneExecutable,
  ),
) {
  const owner = Option.getOrUndefined(yield* readServerState(database))

  if (!owner) {
    return yield* new ServiceError({ message: 'Could not verify the active Harness server.' })
  }

  if (owner.socket !== target.socket || owner.desktopBuild === build) {
    return false
  }

  const fs = yield* FileSystem.FileSystem

  if (!(yield* fs.exists(manager.file))) {
    return false
  }

  yield* prepareRegistration(manager.file, false)

  const lines = (yield* fs.readFileString(manager.file)).split('\n')
  const program = programs.find((candidate) => lines.includes(manager.program(candidate)))

  return (
    program !== undefined &&
    (yield* manager.inspect).pid === owner.pid &&
    (yield* manager.matchesProgram(program))
  )
})

export const desktopServiceUpgrade = (target: DesktopTarget) =>
  Effect.gen(function* () {
    if (!desktopBuild) {
      return undefined
    }

    const database = yield* localDatabase
    const manager = yield* registration(database, 'InspectUpgrade')

    return (yield* needsServiceUpgrade(database, manager, target, desktopBuild))
      ? desktopBuild
      : undefined
  }).pipe(Effect.timeout('15 seconds'))

const notInstalled = (action: ServiceOperation) =>
  action === 'restart'
    ? Effect.fail(new ServiceError({ message: 'Run harness service install first.' }))
    : Effect.succeed('Harness service not installed.')

const confirmedSocket = (action: ServiceOperation, target?: DesktopTarget) =>
  action === 'install' ? undefined : target?.socket

const perform = Effect.fnUntraced(function* (
  action: ServiceOperation,
  database: string,
  manager: Manager,
  target?: DesktopTarget,
) {
  const current = yield* inspectService(database, manager, confirmedSocket(action, target))

  if (!current.installed && action !== 'install') {
    return yield* notInstalled(action)
  }

  if (action === 'status') {
    return serviceDescription(current, manager.file)
  }

  yield* prepareChange(action, manager)

  if (target && action !== 'install') {
    return yield* changeConfirmedService(action, database, manager, target, current.pid)
  }

  if (action !== 'uninstall') {
    return yield* startService(action, manager, database, current, target?.entry ?? Bun.main)
  }

  if (current.loaded) {
    yield* manager.stop
  }

  yield* manager.remove

  return 'Harness service uninstalled.'
})

const changeConfirmedService = Effect.fnUntraced(function* (
  action: 'uninstall' | 'restart',
  database: string,
  manager: Manager,
  target: DesktopTarget,
  pid: number,
) {
  if (
    target.upgradeBuild &&
    !(yield* needsServiceUpgrade(database, manager, target, target.upgradeBuild))
  ) {
    return yield* new ServiceError({
      message: 'The service changed. Reopen Harness and try again.',
    })
  }

  const loaded = yield* stopConfirmedService(database, manager, target.socket, pid)

  if (action === 'uninstall') {
    if (loaded) {
      yield* manager.unload
    }

    yield* manager.remove

    return 'Harness service uninstalled.'
  }

  const start = loaded ? manager.resume : manager.start

  yield* start

  const ready = yield* waitForServer(manager, database, pid)

  if (target.upgradeBuild && ready.desktopBuild !== target.upgradeBuild) {
    return yield* new ServiceError({
      message:
        'The restarted service does not match this version of Harness. Reopen Harness to try again.',
    })
  }

  return describe(ready.pid, ready.url)
})

export const manageService = (
  action: ServiceOperation,
  database: string,
  manager: Manager,
  target?: DesktopTarget,
) => {
  const run = perform(action, database, manager, target)

  if (action === 'status') {
    return run
  }

  const change = Effect.flatMap(SqliteFileLock, (lock) => lock.exclusive(() => run)).pipe(
    Effect.provide(SqliteFileLock.layer(`${database}.service-lock`, 0)),
    Effect.catchTag('SqliteFileLockError', () =>
      Effect.fail(
        new ServiceError({
          message: 'Could not lock the service. Check for another change and try again.',
        }),
      ),
    ),
  )

  return target
    ? change.pipe(
        Effect.forkChild({ uninterruptible: false }),
        Effect.flatMap(Fiber.join),
        Effect.uninterruptible,
      )
    : change
}

type ServiceState = Effect.Success<ReturnType<typeof inspectService>>

const serviceDescription = ({ owner, pid }: ServiceState, file: string) => {
  const status =
    owner && owner.pid === pid
      ? describe(pid, owner.url)
      : 'Harness service installed but not ready.'

  return `${status}\n${file}`
}

const startService = Effect.fnUntraced(function* (
  action: 'install' | 'restart',
  manager: Manager,
  database: string,
  { loaded, pid, owner }: ServiceState,
  entry: string,
) {
  if (owner && owner.pid !== pid) {
    return yield* new ServiceError({
      message: `Another Harness server owns this database (pid ${owner.pid}). Quit the desktop app or stop that server first.`,
    })
  }

  if (action === 'install') {
    if (!owner) {
      yield* installFile(manager, database, entry)
    }

    yield* manager.enable

    if (owner) {
      return describe(pid, owner.url)
    }
  }

  if (loaded) {
    yield* manager.stop
  }

  yield* manager.start

  const ready = yield* waitForServer(manager, database, pid)

  return describe(ready.pid, ready.url)
})

const prepareChange = (action: ServiceOperation, manager: Manager) =>
  action === 'install' ? checkInstall(manager) : prepareRegistration(manager.file, false)

const checkInstall = (manager: Manager) =>
  manager.ready.pipe(
    Effect.timeout('3 seconds'),
    Effect.mapError(
      () =>
        new ServiceError({
          message: 'Cannot reach the user service manager. Check your login session.',
        }),
    ),
    Effect.andThen(prepareRegistration(manager.file, true)),
  )

export const checkServiceInstall = localDatabase.pipe(
  Effect.flatMap(registration),
  Effect.flatMap(checkInstall),
)

export const localService = (action: ServiceOperation, target?: DesktopTarget) =>
  Effect.gen(function* () {
    const database = yield* localDatabase

    return yield* manageService(action, database, yield* registration(database), target)
  })
