import { ListSkills as ListSkillsRequest, SkillSummary } from '@harness/contracts/mention-sources'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class ListSkills extends Query.Service<ListSkills>()('workspace/ListSkills', {
  args: ListSkillsRequest.fields,
  success: Schema.Array(SkillSummary),
  error: WorkspaceError,
  staleTime: '10 seconds',
  idleTimeToLive: '1 minute',
  refetchInterval: '10 seconds',
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.ListSkills))
}
