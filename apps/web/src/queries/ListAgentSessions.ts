import { AgentSessions } from '@harness/contracts/agent-session'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Query } from 'effect/ui'

import { requireServerSupport, workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class ListAgentSessions extends Query.Service<ListAgentSessions>()(
  'projects/ListAgentSessions',
  {
    args: { project: Schema.NonEmptyString },
    success: AgentSessions,
    error: WorkspaceError,
    staleTime: '5 seconds',
    idleTimeToLive: '30 seconds',
  },
) {
  static readonly layer = this.toLayer(
    workspaceCall((client) => (request) => requireServerSupport(client.ListAgentSessions(request))),
  )
}
