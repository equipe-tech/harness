import { Console, Effect, Stream } from 'effect'

import {
  WorkspaceClient,
  WorkspaceWatch,
  workspaceFailure,
} from '../../web/src/workspace/services/WorkspaceClient.ts'

export const nodeStatus = Effect.flatMap(WorkspaceClient, (client) =>
  client.GetServerStatus().pipe(
    Effect.mapError(workspaceFailure),
    Effect.map(({ mode, startup, activeRuns }) => ({ mode, startup, activeRuns })),
  ),
)

export const watchNode = Effect.gen(function* () {
  const status = yield* nodeStatus

  yield* Console.log(`Active runs: ${status.activeRuns}`)

  return yield* (yield* WorkspaceWatch).pipe(
    Stream.runForEach(({ reconnecting, threads }) =>
      Console.log(reconnecting ? 'Reconnecting' : `Connected: ${threads.length} threads`),
    ),
  )
})
