import { delimiter, dirname, isAbsolute, join } from 'node:path'

import { Config, Effect, Fiber, FileSystem, Option } from 'effect'

import { localDatabase, readServerState, ServerNotRunning } from './local-connection.ts'
import { desktopBuild, serverPort } from './local-server.ts'
import { serviceChange } from './service-change.ts'
import { registration, ServiceError, serviceProgram } from './service-manager.ts'
import type { userService } from './service-manager.ts'
import { prepareRegistration } from './service-registration.ts'
import { stillStarting, waitForServer } from './service-startup.ts'
import { stopConfirmedService } from './service-stop.ts'

export type ServiceOperation = 'install' | 'status' | 'restart' | 'uninstall'

type Manager = ReturnType<typeof userService>

const installedProgram = (entry: string) => {
  const compiled = desktopBuild ? 'Desktop' : 'Native'

  return serviceProgram(process.execPath, entry, Bun.isStandaloneExecutable ? compiled : 'Source')
}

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
    ...installedProgram(entry),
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
) {
  const owner = Option.getOrUndefined(yield* readServerState(database))

  if (!owner) {
    return yield* new ServiceError({ message: 'Could not verify the active Harness server.' })
  }

  if (owner.socket !== target.socket || owner.desktopBuild === build) {
    return false
  }

  return (yield* desktopServicePid(manager, target.entry)) === owner.pid
})

const desktopServicePid = Effect.fnUntraced(function* (manager: Manager, entry: string) {
  const fs = yield* FileSystem.FileSystem

  if (!(yield* fs.exists(manager.file))) {
    return 0
  }

  yield* prepareRegistration(manager.file, false)

  const file = yield* fs.readFileString(manager.file)
  const program = installedProgram(entry)

  if (!file.split('\n').includes(manager.program(program))) {
    return 0
  }

  const { pid } = yield* manager.inspect

  return pid > 0 && (yield* manager.matchesProgram(program)) ? pid : 0
})

export const waitForDesktopService = Effect.fnUntraced(function* (
  database: string,
  manager: Manager,
  entry: string,
  waiting: Effect.Effect<void>,
) {
  const inspect = desktopServicePid(manager, entry).pipe(Effect.timeout('15 seconds'))
  const pid = yield* inspect

  if (pid === 0) {
    return yield* new ServerNotRunning()
  }

  yield* waiting

  const ready = yield* waitForServer(manager, database, 0)

  if (ready.pid !== pid || (yield* inspect) !== pid) {
    return yield* new ServerNotRunning()
  }

  return ready.socket
})

export const desktopServiceStartup = (entry: string, waiting: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const database = yield* localDatabase
    const manager = yield* registration(database, 'InspectUpgrade')

    return yield* waitForDesktopService(database, manager, entry, waiting)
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
  action: Exclude<ServiceOperation, 'status'>,
  database: string,
  manager: Manager,
  mark: Effect.Effect<void, ServiceError>,
  target?: DesktopTarget,
) {
  const current = yield* inspectService(database, manager, confirmedSocket(action, target))

  if (!current.installed && action !== 'install') {
    return yield* notInstalled(action)
  }

  yield* prepareChange(action, manager)

  if (target && action !== 'install') {
    return yield* changeConfirmedService(action, database, manager, mark, target, current.pid)
  }

  if (action !== 'uninstall') {
    return yield* startService(action, manager, database, mark, current, target?.entry ?? Bun.main)
  }

  yield* mark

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
  mark: Effect.Effect<void, ServiceError>,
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

  yield* mark

  const loaded = yield* stopConfirmedService(database, manager, target.socket, pid)

  if (action === 'uninstall') {
    if (loaded) {
      yield* manager.unload
    }

    yield* manager.remove

    return 'Harness service uninstalled.'
  }

  yield* loaded ? manager.resume : manager.start

  return { previous: pid }
})

export const manageService = Effect.fnUntraced(function* (
  action: ServiceOperation,
  database: string,
  manager: Manager,
  target?: DesktopTarget,
) {
  if (action === 'status') {
    const current = yield* inspectService(database, manager, target?.socket)

    return current.installed
      ? serviceDescription(current, manager.file)
      : yield* notInstalled(action)
  }

  const { change, confirm } = serviceChange(database)
  const mutation = change((mark) => perform(action, database, manager, mark, target))

  const result = yield* target
    ? mutation.pipe(Effect.forkChild, Effect.flatMap(Fiber.join), Effect.uninterruptible)
    : mutation

  if (typeof result === 'string') {
    return result
  }

  const ready = yield* waitForServer(manager, database, result.previous)

  yield* confirm

  if (target?.upgradeBuild && ready.desktopBuild !== target.upgradeBuild) {
    return yield* new ServiceError({
      message:
        'The restarted service does not match this version of Harness. Reopen Harness to try again.',
    })
  }

  return describe(ready.pid, ready.url)
})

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
  mark: Effect.Effect<void, ServiceError>,
  { loaded, pid, owner }: ServiceState,
  entry: string,
) {
  if (owner && owner.pid !== pid) {
    return yield* new ServiceError({
      message: `Another Harness server owns this database (pid ${owner.pid}). Quit the desktop app or stop that server first.`,
    })
  }

  if (action === 'install' && owner) {
    yield* manager.enable

    return describe(pid, owner.url)
  }

  if (action === 'install' && pid > 0) {
    return yield* stillStarting()
  }

  yield* mark

  if (action === 'install') {
    yield* installFile(manager, database, entry)

    yield* manager.enable
  }

  if (loaded) {
    yield* manager.stop
  }

  yield* manager.start

  return { previous: pid }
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
