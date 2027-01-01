import { NewChat, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { AccountsTag } from '../settings/provider-accounts.ts'
import { ProjectsTag } from '../workspace/projects-tag.ts'
import { EnvironmentProjection } from '../workspace/services/EnvironmentProjection.ts'
import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetNewChat extends Query.Service<GetNewChat>()('workspace/GetNewChat', {
  args: {},
  success: NewChat,
  error: WorkspaceError,
  staleTime: 0,
  tags: [ProjectsTag, AccountsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.flatMap(EnvironmentProjection, (projection) =>
      workspaceCall(
        (client) => () =>
          client
            .GetNewChat()
            .pipe(Effect.tap((data) => Effect.sync(() => projection?.projects(data)))),
      ),
    ),
  )
}
