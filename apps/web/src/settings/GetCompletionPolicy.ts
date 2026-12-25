import { CompletionSettings } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetCompletionPolicy extends Query.Service<GetCompletionPolicy>()(
  'settings/GetCompletionPolicy',
  {
    args: { project: CompletionSettings.fields.project },
    success: CompletionSettings,
    error: WorkspaceError,
    staleTime: 0,
    idleTimeToLive: 0,
  },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.GetCompletionPolicy))
}
