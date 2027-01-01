import type { ServiceOperation } from '@harness/server/service-lifecycle'
import { Console, Deferred, Effect } from 'effect'
import { Command } from 'effect/cli'

import { reportError } from './terminal-output.ts'

const provisioningSignals = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const

const cancellation = Effect.acquireRelease(
  Effect.sync(() => {
    const cancelled = Deferred.makeUnsafe<void>()
    const interrupt = () => Deferred.doneUnsafe(cancelled, Effect.void)

    for (const signal of provisioningSignals) {
      process.on(signal, interrupt)
    }

    return { cancelled, interrupt }
  }),
  ({ interrupt }) =>
    Effect.sync(() => {
      for (const signal of provisioningSignals) {
        process.off(signal, interrupt)
      }
    }),
)

const provisionFailure = (message: string, rolledBack: boolean) => {
  process.exitCode = rolledBack ? 10 : 11

  reportError(message)

  return rolledBack ? 'HARNESS_SERVICE_ROLLED_BACK' : 'HARNESS_SERVICE_UNCERTAIN'
}

const provision = Command.make('provision', {}, () =>
  Effect.gen(function* () {
    const { cancelled } = yield* cancellation

    const { provisionLocalService } = yield* Effect.promise(
      () => import('@harness/server/service-lifecycle'),
    )

    const result = yield* provisionLocalService.pipe(
      Effect.as('HARNESS_SERVICE_PROVISIONED'),
      Effect.raceFirst(Deferred.await(cancelled).pipe(Effect.as('cancelled'))),
      Effect.catch((error) =>
        Effect.sync(() =>
          provisionFailure(
            error._tag === 'ServiceProvisionError' || error._tag === 'ServiceError'
              ? error.message
              : 'Could not verify the Harness service configuration and paths.',
            error._tag === 'ServiceProvisionError' && error.rolledBack,
          ),
        ),
      ),
    )

    yield* Console.log(
      result === 'cancelled'
        ? provisionFailure('Harness service provisioning was interrupted.', false)
        : result,
    )
  }).pipe(Effect.scoped),
).pipe(Command.withDescription('Start a new systemd user service on a fresh Linux installation.'))

const operation = (action: ServiceOperation, description: string) =>
  Command.make(action, {}, () =>
    Effect.promise(() => import('@harness/server/service-lifecycle')).pipe(
      Effect.flatMap(({ localService }) => localService(action)),
      Effect.flatMap(Console.log),
      Effect.catch((error) =>
        Effect.sync(() =>
          reportError(
            error._tag === 'ServiceError'
              ? error.message
              : `Could not ${action} the Harness service. Check your configuration and permissions.`,
          ),
        ),
      ),
    ),
  ).pipe(Command.withDescription(description))

export const serviceCommand = Command.make('service').pipe(
  Command.withDescription('Manage the background server for this database.'),
  Command.withSubcommands([
    provision,
    operation('install', 'Install and start the user service.'),
    operation('status', 'Show the service registration and server status.'),
    operation(
      'restart',
      'Restart the service. Runs active in the last hour continue after it, up to five times for each message.',
    ),
    operation('uninstall', 'Stop the service and remove it from startup.'),
  ]),
)
