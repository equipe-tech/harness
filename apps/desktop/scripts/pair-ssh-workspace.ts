import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Console, Effect } from 'effect'

import { pairSshWorkspace, SshError } from '../src/ssh-pairing.ts'

const [, , output, ...extra] = process.argv

const pair =
  output && !extra.length
    ? pairSshWorkspace(output)
    : Effect.fail(new SshError({ reason: 'Configuration' }))

BunRuntime.runMain(
  pair.pipe(
    Effect.provide(BunServices.layer),
    Effect.tapError(() => Console.error('Could not save a new private Harness pairing.')),
  ),
  { disableErrorReporting: true },
)
