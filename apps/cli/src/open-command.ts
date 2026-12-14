import { requestPairingLink } from '@harness/server/local-connection'
import { Console, Effect, Redacted } from 'effect'
import { Command } from 'effect/cli'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { serverFileErrors } from './server-client.ts'

const browserOpener = process.platform === 'darwin' ? 'open' : 'xdg-open'

const openInBrowser = (link: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const code = yield* spawner.exitCode(
      ChildProcess.make(browserOpener, [link], {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      }),
    )

    return code === 0
  }).pipe(Effect.orElseSucceed(() => false))

export const openCommand = Command.make('open', {}, () =>
  Effect.gen(function* () {
    const link = Redacted.value(yield* requestPairingLink)

    if (!(yield* openInBrowser(link))) {
      yield* Console.log(link)
    }
  }).pipe(Effect.catchTags(serverFileErrors)),
).pipe(Command.withDescription('Open Harness in the browser.'))
