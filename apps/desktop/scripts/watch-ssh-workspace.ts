import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Console, Effect } from 'effect'

import { watchNode } from '../src/node-monitor.ts'
import { withSshWorkspace } from '../src/ssh-workspace.ts'

const [, , route, pairing, ...extra] = process.argv

const run =
  route && pairing && !extra.length
    ? withSshWorkspace(route, pairing, watchNode)
    : Effect.fail({ reason: 'Usage: watch-ssh-workspace.ts <route file> <pairing file>' })

BunRuntime.runMain(
  run.pipe(
    Effect.provide(BunServices.layer),
    Effect.tapError(({ reason }) => Console.error(reason)),
  ),
  { disableErrorReporting: true },
)
