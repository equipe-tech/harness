import {
  ImportAgentSession as ImportRequest,
  ImportedAgentSession,
} from '@harness/contracts/agent-session'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Command } from 'effect/ui'

import { ListAgentSessions } from '../queries/ListAgentSessions.ts'
import { ProjectsTag } from '../workspace/projects-tag.ts'
import { requireServerSupport, workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class ImportAgentSession extends Command.Service<ImportAgentSession>()(
  'projects/ImportAgentSession',
  {
    args: ImportRequest.fields,
    success: ImportedAgentSession,
    error: WorkspaceError,
    invalidates: () => [ProjectsTag, ListAgentSessions],
  },
) {
  static readonly layer = this.toLayer(
    workspaceCall(
      (client) => (request) => requireServerSupport(client.ImportAgentSession(request)),
    ),
  )
}
