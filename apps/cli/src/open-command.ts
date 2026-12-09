import {
  mintPairingToken,
  pairingLink,
  sessionCrypto,
  sessionKey,
} from '@harness/server/browser-session'
import { Clock, Console, Effect } from 'effect'
import { Command } from 'effect/cli'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { pairingServer, serverFileErrors } from './server-client.ts'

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
    const { url, key } = yield* pairingServer
    const token = yield* mintPairingToken(yield* sessionKey(key), yield* Clock.currentTimeMillis)
    const link = pairingLink(url, token)

    if (!(yield* openInBrowser(link))) {
      yield* Console.log(link)
    }
  }).pipe(Effect.provide(sessionCrypto), Effect.catchTags(serverFileErrors)),
).pipe(Command.withDescription('Open Harness in the browser.'))
