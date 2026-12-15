import { ServerStatus } from '@harness/contracts/server-status'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class GetServerStatus extends Query.Service<GetServerStatus>()('settings/GetServerStatus', {
  args: {},
  success: ServerStatus,
  error: WorkspaceError,
  staleTime: '5 seconds',
  idleTimeToLive: 0,
  refetchInterval: '5 seconds',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return () =>
        client
          .GetServerStatus()
          .pipe(Effect.timeout('5 seconds'), Effect.mapError(workspaceFailure))
    }),
  )
}
