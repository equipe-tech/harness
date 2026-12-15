import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { sidecarSession } from './sidecar-session.ts'

const state = join(homedir(), 'threads.sqlite.server.json')
let reachable = false

const managerExit = (action: string) => {
  if (!reachable) {
    reachable = true

    return 70
  }

  if (action === 'bootstrap' || action === 'start') {
    return existsSync(state) ? 72 : 71
  }

  return 0
}

BunRuntime.runMain(
  sidecarSession.pipe(
    Effect.scoped,
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, (real) =>
      ChildProcessSpawner.make((command) => {
        if (command._tag !== 'StandardCommand') {
          return Effect.die('Unexpected pipe')
        }

        const action = command.args[command.args[0] === '--user' ? 1 : 0]

        return real.spawn(
          ChildProcess.make(process.execPath, [
            '-e',
            `process.exit(${managerExit(String(action))})`,
          ]),
        )
      }),
    ),
    Effect.provide(BunServices.layer),
  ),
)
