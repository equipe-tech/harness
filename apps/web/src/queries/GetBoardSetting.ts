import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { requireServerSupport, WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export class GetBoardSetting extends Query.Service<GetBoardSetting>()('settings/GetBoardSetting', {
  args: {},
  success: Schema.Boolean,
  error: WorkspaceError,
  staleTime: '1 minute',
}) {
  static readonly layer = this.toLayer(
    Effect.map(WorkspaceClient, (client) => () => requireServerSupport(client.GetBoardSetting())),
  )
}
