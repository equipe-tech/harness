import { ProjectCheckout, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { ProjectsTag } from '../workspace/projects-tag.ts'
import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class GetProjectCheckout extends Query.Service<GetProjectCheckout>()(
  'workspace/GetProjectCheckout',
  {
    args: { project: Schema.NonEmptyString },
    success: ProjectCheckout,
    error: WorkspaceError,
    staleTime: 0,
    tags: [ProjectsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ project }) =>
        client.GetProjectCheckout({ project }).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
