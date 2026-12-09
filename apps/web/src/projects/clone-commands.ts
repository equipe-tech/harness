import { CloneProgress, CloneRepository } from '@harness/contracts/github-repositories'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { ConnectionsTag } from '../settings/github-connection.ts'
import { ProjectsTag } from '../workspace/projects-tag.ts'
import { CloneRepositoryStream } from '../workspace/services/WorkspaceClient.ts'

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
