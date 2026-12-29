import type { ServiceOperation } from '@harness/server/service-lifecycle'
import { Console, Effect } from 'effect'
import { Command } from 'effect/cli'

import { reportError } from './terminal-output.ts'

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
    operation('install', 'Install and start the user service.'),
    operation('status', 'Show the service registration and server status.'),
    operation(
      'restart',
      'Restart the service. Runs active in the last hour continue after it, up to five times for each message.',
    ),
    operation('uninstall', 'Stop the service and remove it from startup.'),
  ]),
)
