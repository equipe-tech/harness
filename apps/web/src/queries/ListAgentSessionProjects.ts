import { AgentSessionProjects } from '@harness/contracts/agent-session'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { ProjectsTag } from '../workspace/projects-tag.ts'
import { requireServerSupport, WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export class ListAgentSessionProjects extends Query.Service<ListAgentSessionProjects>()(
  'projects/ListAgentSessionProjects',
  {
    args: {},
    success: AgentSessionProjects,
    error: WorkspaceError,
    staleTime: '30 seconds',
    idleTimeToLive: '5 minutes',
    tags: [ProjectsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => () => requireServerSupport(client.ListAgentSessionProjects()),
    ),
  )
}
