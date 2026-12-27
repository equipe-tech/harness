import { ThreadId } from '@harness/contracts/ids'
import { DiffFiles } from '@harness/contracts/pull-request-detail'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command, Component, Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

const args = { id: ThreadId, cwd: Schema.String }

export class GetCheckoutFiles extends Query.Service<GetCheckoutFiles>()(
  'workspace/GetCheckoutFiles',
  {
    args,
    success: DiffFiles,
    error: WorkspaceError,
    staleTime: 0,
    idleTimeToLive: 0,
  },
) {
  static readonly layer = this.toLayer(
    workspaceCall(
      (client) =>
        ({ id }) =>
          client.GetCheckoutFiles({ id }),
    ),
  )
}

export const RefreshCheckoutFiles = Command.make(
  'workspace/RefreshCheckoutFiles',
  { args },
  (checkout) => GetCheckoutFiles.invalidate(checkout).pipe(Effect.as(Component.noop)),
)
