import { Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export const WorkspaceTag = Query.Tag('workspace')

export const ProjectsTag = Query.Tag('projects')

export class GetWorkspace extends Query.Service<GetWorkspace>()('workspace/GetWorkspace', {
  args: {},
  success: Workspace,
  error: WorkspaceError,
  staleTime: 0,
  refetchInterval: '2 seconds',
  tags: [WorkspaceTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return () => client.GetWorkspace().pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
