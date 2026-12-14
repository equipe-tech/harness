import {
  CloneProgress,
  CloneRepository,
  GitHubProjectOrigin,
} from '@harness/contracts/github-repositories'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { ConnectionsTag } from '../settings/github-connection.ts'
import { ProjectsTag } from '../workspace/projects-tag.ts'
import {
  CloneRepositoryStream,
  WorkspaceClient,
  workspaceFailure,
} from '../workspace/services/WorkspaceClient.ts'

export class CheckProjectOrigin extends Command.Service<CheckProjectOrigin>()(
  'projects/CheckProjectOrigin',
  {
    args: GitHubProjectOrigin.fields,
    success: Schema.Boolean,
    error: WorkspaceError,
    mode: 'switch',
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) =>
        client.CheckGitHubProjectOrigin(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class StartClone extends Command.Service<StartClone>()('projects/StartClone', {
  args: CloneRepository.fields,
  success: CloneProgress,
  error: WorkspaceError,
  stream: true,
  mode: 'switch',
  invalidates: () => [ProjectsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(CloneRepositoryStream, (clone) => clone))
}

export class RefreshGitHub extends Command.Service<RefreshGitHub>()('projects/RefreshGitHub', {
  args: {},
  success: Schema.Void,
  invalidates: () => [ConnectionsTag],
}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.void))
}
