import { NamingSettings, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetNamingSettings extends Query.Service<GetNamingSettings>()(
  'settings/GetNamingSettings',
  { success: NamingSettings, error: WorkspaceError, staleTime: '5 seconds' },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => () => client.GetNamingSettings()))
}
