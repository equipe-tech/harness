import { CoordinationSettings } from '@harness/contracts/coordination'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class GetCoordination extends Query.Service<GetCoordination>()('projects/GetCoordination', {
  args: { project: CoordinationSettings.fields.project },
  success: CoordinationSettings,
  error: WorkspaceError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (args) => client.GetCoordination(args).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
