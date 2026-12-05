import { NewChat, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'
import { ProjectsTag } from './GetWorkspace.ts'

export class GetNewChat extends Query.Service<GetNewChat>()('workspace/GetNewChat', {
  args: {},
  success: NewChat,
  error: WorkspaceError,
  staleTime: 0,
  tags: [ProjectsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return () => client.GetNewChat().pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
