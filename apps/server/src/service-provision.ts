import { serverStateFile } from '@harness/contracts/server-state'
import { Data, Effect, Fiber, FileSystem, Option, Schema } from 'effect'

import { readServerState } from './local-connection.ts'
import { optionalInfo } from './optional-path.ts'
import { serviceChange } from './service-change.ts'
import { serviceChanged } from './service-manager.ts'
import type { Launch, provisionManager, ServiceError } from './service-manager.ts'
import { checkFreshDatabase, provisionFiles } from './service-provision-files.ts'
import { waitForServer } from './service-startup.ts'
import { stopConfirmedService } from './service-stop.ts'

type Manager = ReturnType<typeof provisionManager>

type Files = Effect.Success<ReturnType<typeof provisionFiles>>

type Instance = { readonly pid: number; readonly invocation: string; socket?: string }

class ServiceProvisionError extends Data.TaggedError('ServiceProvisionError')<{
  readonly message: string
  readonly rolledBack: boolean
}> {}

const describeFailure = (stage: string, tag: string) => {
  switch (tag) {
    case 'TimeoutError':
      return `Timed out trying to ${stage}.`
    case 'ExistingInstallation':
      return 'Harness service provisioning requires a fresh installation.'
    case 'UntrustedServerFile':
      return 'Unsafe Harness provisioning path.'
    default:
      return `Could not ${stage}.`
  }
}

const decodeUnit = Schema.decodeUnknownEffect(
  Schema.Struct({
    LoadState: Schema.NonEmptyString,
    ActiveState: Schema.NonEmptyString,
    MainPID: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
    FragmentPath: Schema.String,
    UnitFileState: Schema.String,
    DropInPaths: Schema.Literal(''),
    Job: Schema.Literal(''),
    NeedDaemonReload: Schema.Literal('no'),
    InvocationID: Schema.optionalKey(Schema.String),
  }),
)

const parseProperties = Effect.fnUntraced(function* (output: string | undefined) {
  const fields = new Map<string, string>()

  for (const line of output?.trimEnd().split('\n') ?? []) {
    const index = line.indexOf('=')
    const name = line.slice(0, index)

    if (index < 1 || fields.has(name)) {
      return yield* serviceChanged()
    }

    fields.set(name, line.slice(index + 1))
  }

  return yield* decodeUnit(Object.fromEntries(fields)).pipe(Effect.mapError(serviceChanged))
})

const inspectUnit = (manager: Manager) =>
  Effect.gen(function* () {
    const unit = yield* parseProperties(yield* manager.show)

    const loaded =
      unit.LoadState === 'loaded' &&
      unit.FragmentPath === manager.file &&
      unit.UnitFileState === 'enabled'

    const absent = unit.LoadState === 'not-found' && !unit.FragmentPath && !unit.UnitFileState

    if (!loaded && !absent) {
      return yield* serviceChanged()
    }

    return {
      loaded,
      pid: unit.MainPID,
      active: unit.ActiveState,
      invocation: unit.InvocationID ?? '',
    }
  })

type Unit = Effect.Success<ReturnType<typeof inspectUnit>>

const idle = (unit: Unit, loaded?: boolean) =>
  (loaded === undefined || unit.loaded === loaded) && unit.pid === 0 && unit.active === 'inactive'
    ? Effect.void
    : Effect.fail(serviceChanged())

const running = (unit: Unit) => unit.loaded && unit.active === 'active' && unit.pid > 0

const sameInstance = (unit: Unit, started: Instance) =>
  running(unit) && unit.pid === started.pid && unit.invocation === started.invocation

const startedInstance = Effect.fnUntraced(function* (manager: Manager, launch: Launch) {
  const unit = yield* inspectUnit(manager)

  if (
    !running(unit) ||
    !/^[0-9a-f]{32}$/u.test(unit.invocation) ||
    !(yield* manager.matchesProgram(launch))
  ) {
    return yield* serviceChanged()
  }

  return unit
})

const inspectInstance = (manager: Manager, started: Instance, allowStopped: boolean) =>
  Effect.gen(function* () {
    const unit = yield* inspectUnit(manager)

    if (allowStopped && unit.pid === 0) {
      yield* idle(unit, true)
    } else if (!sameInstance(unit, started)) {
      return yield* serviceChanged()
    }

    return unit
  })

const stopOwned = Effect.fnUntraced(function* (
  manager: Manager,
  launch: Launch,
  files: Files,
  started: Instance,
) {
  yield* files.verify(false)

  const instance = yield* startedInstance(manager, launch)

  if (!sameInstance(instance, started)) {
    return yield* serviceChanged()
  }

  const inspect = inspectInstance(manager, started, true)
  const owner = yield* waitForServer({ inspect }, launch.database, 0)

  if (started.socket !== undefined && started.socket !== owner.socket) {
    return yield* serviceChanged()
  }

  yield* stopConfirmedService(launch.database, { inspect }, owner.socket, started.pid)
})

const rollback = Effect.fnUntraced(function* (
  manager: Manager,
  launch: Launch,
  files: Files,
  started: Instance | undefined,
) {
  const fs = yield* FileSystem.FileSystem
  const unit = yield* inspectUnit(manager)

  if (unit.pid > 0 && started) {
    yield* stopOwned(manager, launch, files, started)
  } else {
    yield* idle(unit)
  }

  if (yield* files.remove) {
    yield* manager.reload
  }

  if (yield* optionalInfo(fs, serverStateFile(launch.database))) {
    return yield* serviceChanged()
  }

  yield* files.discardEmptyDatabase

  yield* files.absent

  yield* idle(yield* inspectUnit(manager), false)
})

const confirmStartup = Effect.fnUntraced(function* (
  manager: Manager,
  launch: Launch,
  files: Files,
  started: Instance,
) {
  const inspect = inspectInstance(manager, started, false)
  const ready = yield* waitForServer({ inspect }, launch.database, 0)

  started.socket = ready.socket

  yield* files.verify(false)

  const owner = Option.getOrUndefined(yield* readServerState(launch.database))

  if (
    owner?.pid !== started.pid ||
    owner.socket !== ready.socket ||
    !(yield* manager.matchesProgram(launch))
  ) {
    return yield* serviceChanged()
  }

  yield* inspect
})

export const provisionService = (manager: Manager, launch: Launch, binary: FileSystem.File.Info) =>
  Effect.suspend(() => {
    let stage = 'check the database path and lock'
    let rolledBack = false

    const provision = Effect.fnUntraced(function* (mark: Effect.Effect<void, ServiceError>) {
      stage = 'verify that the service is not registered or running'

      yield* idle(yield* inspectUnit(manager), false)

      const files = yield* provisionFiles(
        launch.database,
        launch.executable,
        binary,
        manager.file,
        manager.render(launch),
      )

      let started: Instance | undefined

      const install = Effect.gen(function* () {
        stage = 'reserve the new database and service registration'

        yield* mark

        yield* idle(yield* inspectUnit(manager), false)

        yield* files.install

        stage = 'load the new systemd user service'

        yield* files.verify(true)

        yield* manager.reload

        yield* idle(yield* inspectUnit(manager), true)

        yield* files.verify(true)

        stage = 'start the new systemd user service'

        yield* manager.start

        started = yield* startedInstance(manager, launch)

        stage = 'confirm the new server and its service process'

        yield* confirmStartup(manager, launch, files, started)
      })

      yield* install.pipe(
        Effect.onError(() =>
          rollback(manager, launch, files, started).pipe(
            Effect.timeout('15 seconds'),
            Effect.forkChild,
            Effect.flatMap(Fiber.join),
            Effect.match({
              onSuccess: () => {
                rolledBack = true
              },
              onFailure: () => {
                rolledBack = false
              },
            }),
          ),
        ),
      )
    }, Effect.scoped)

    return checkFreshDatabase(launch.database).pipe(
      Effect.andThen(serviceChange(launch.database).change(provision)),
      Effect.timeout('45 seconds'),
      Effect.mapError(
        (error) =>
          new ServiceProvisionError({
            message: describeFailure(stage, error._tag),
            rolledBack,
          }),
      ),
    )
  })
