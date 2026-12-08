import { NewChat, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { AccountsTag } from '../settings/provider-accounts.ts'
import { ProjectsTag } from '../workspace/projects-tag.ts'
import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class GetNewChat extends Query.Service<GetNewChat>()('workspace/GetNewChat', {
  args: {},
  success: NewChat,
  error: WorkspaceError,
  staleTime: 0,
  tags: [ProjectsTag, AccountsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return () => client.GetNewChat().pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
