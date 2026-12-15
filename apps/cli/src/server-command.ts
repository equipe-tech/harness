import { readServerState } from '@harness/server/local-connection'
import { runLocalServer, withLocalServer } from '@harness/server/local-server'
import { Effect, Option } from 'effect'
import { Command, Flag } from 'effect/cli'

import { serverFileErrors } from './server-client.ts'
import { reportError } from './terminal-output.ts'

const terminated = Effect.callback<void>((resume) => {
  const stop = () => resume(Effect.void)

  process.once('SIGINT', stop)

  process.once('SIGTERM', stop)

  return Effect.sync(() => {
    process.off('SIGINT', stop)

    process.off('SIGTERM', stop)
  })
})

export const serverCommand = Command.make(
  'server',
  {
    quiet: Flag.Boolean('quiet').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Do not print the server URL or pairing link.'),
    ),
  },
  ({ quiet }) =>
    (quiet ? withLocalServer(() => Effect.never) : runLocalServer).pipe(
      Effect.raceFirst(terminated),
      Effect.catchTag('ServerOwnershipError', (error) =>
        Effect.map(readServerState(error.database), (state) =>
          reportError(
            Option.match(state, {
              onNone: () => error.message,
              onSome: ({ pid, url }) => `A Harness server already runs at ${url} (pid ${pid}).`,
            }),
          ),
        ),
      ),
      Effect.catchTag('UntrustedServerFile', serverFileErrors.UntrustedServerFile),
      Effect.catch((error) =>
        Effect.sync(() =>
          reportError(`Could not start the Harness server: ${error.message || error._tag}.`),
        ),
      ),
    ),
).pipe(Command.withDescription('Run the local server that owns thread execution.'))
