import { ThreadId } from '@harness/contracts/ids'
import { InheritedConversation } from '@harness/contracts/thread-fork'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetInheritedConversation extends Query.Service<GetInheritedConversation>()(
  'workspace/GetInheritedConversation',
  {
    args: { id: ThreadId },
    success: InheritedConversation,
    error: WorkspaceError,
    staleTime: '1 minute',
    idleTimeToLive: '1 minute',
  },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.GetInheritedConversation))
}
