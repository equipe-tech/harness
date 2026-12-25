import { GroupThreads, ProjectGroups } from '@harness/contracts/coordination'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Command } from 'effect/ui'

import { requireServerSupport, WorkspaceClient } from './services/WorkspaceClient.ts'

export class ChangeThreadGroup extends Command.Service<ChangeThreadGroup>()(
  'workspace/ChangeThreadGroup',
  { args: { request: GroupThreads }, success: ProjectGroups, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ request }) => requireServerSupport(client.EditThreadGroup(request))
    }),
  )
}
