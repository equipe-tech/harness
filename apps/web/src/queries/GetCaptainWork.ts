import { CaptainWork } from '@harness/contracts/captain'
import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { requireServerSupport, WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export class GetCaptainWork extends Query.Service<GetCaptainWork>()('workspace/GetCaptainWork', {
  args: { id: ThreadId },
  success: Schema.Array(CaptainWork),
  error: WorkspaceError,
  staleTime: 0,
  refetchInterval: '2 seconds',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ id }) =>
          requireServerSupport(client.GetCaptainWork({ id })),
    ),
  )
}
