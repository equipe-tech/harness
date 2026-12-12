import { ProjectSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { ProjectsTag } from '../workspace/projects-tag.ts'
import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class ListProjects extends Query.Service<ListProjects>()('projects/ListProjects', {
  args: {},
  success: Schema.Array(ProjectSummary),
  error: WorkspaceError,
  staleTime: '5 seconds',
  tags: [ProjectsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return () => client.ListProjects().pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
