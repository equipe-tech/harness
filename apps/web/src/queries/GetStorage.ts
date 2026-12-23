import { StorageReport } from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class GetStorage extends Query.Service<GetStorage>()('settings/GetStorage', {
  args: {},
  success: StorageReport,
  error: WorkspaceError,
  staleTime: 'Infinity',
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return () =>
        client.GetStorage().pipe(Effect.timeout('1 minute'), Effect.mapError(workspaceFailure))
    }),
  )
}
