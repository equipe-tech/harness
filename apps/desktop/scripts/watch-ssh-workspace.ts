import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Console, Effect, Stream } from 'effect'

import {
  WorkspaceClient,
  WorkspaceWatch,
  workspaceFailure,
} from '../../web/src/workspace/services/WorkspaceClient.ts'
import { withSshWorkspace } from '../src/ssh-workspace.ts'

const watch = Effect.gen(function* () {
  const client = yield* WorkspaceClient

  const status = yield* client.GetServerStatus().pipe(Effect.mapError(workspaceFailure))

  yield* Console.log(`Active runs: ${status.activeRuns}`)

  return yield* (yield* WorkspaceWatch).pipe(
    Stream.runForEach(({ reconnecting, threads }) =>
      Console.log(reconnecting ? 'Reconnecting' : `Connected: ${threads.length} threads`),
    ),
  )
})

const [, , route, pairing, ...extra] = process.argv

const run =
  route && pairing && !extra.length
    ? withSshWorkspace(route, pairing, watch)
    : Effect.fail({ reason: 'Usage: watch-ssh-workspace.ts <route file> <pairing file>' })

BunRuntime.runMain(
  run.pipe(
    Effect.provide(BunServices.layer),
    Effect.tapError(({ reason }) => Console.error(reason)),
  ),
  { disableErrorReporting: true },
)
