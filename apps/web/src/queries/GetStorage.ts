import { StorageReport } from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetStorage extends Query.Service<GetStorage>()('settings/GetStorage', {
  args: {},
  success: StorageReport,
  error: WorkspaceError,
  staleTime: 'Infinity',
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    workspaceCall((client) => () => client.GetStorage().pipe(Effect.timeout('1 minute'))),
  )
}
