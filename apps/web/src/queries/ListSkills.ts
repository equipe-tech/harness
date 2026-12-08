import { ListSkills as ListSkillsRequest, SkillSummary } from '@harness/contracts/mention-sources'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class ListSkills extends Query.Service<ListSkills>()('workspace/ListSkills', {
  args: ListSkillsRequest.fields,
  success: Schema.Array(SkillSummary),
  error: WorkspaceError,
  staleTime: '10 seconds',
  idleTimeToLive: 'Infinity',
  refetchInterval: '10 seconds',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.ListSkills(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
