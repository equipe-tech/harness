import { ScheduledMessageList } from '@harness/contracts/scheduled-message'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { requireServerSupport, WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export class ListScheduledMessages extends Query.Service<ListScheduledMessages>()(
  'workspace/ListScheduledMessages',
  {
    args: {},
    success: ScheduledMessageList,
    error: WorkspaceError,
    staleTime: '5 seconds',
    refetchInterval: '5 seconds',
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => () => requireServerSupport(client.ListScheduledMessages()),
    ),
  )
}
