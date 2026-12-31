import { StandingOrders } from '@harness/contracts/captain'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { requireServerSupport, WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export class GetStandingOrders extends Query.Service<GetStandingOrders>()(
  'projects/GetStandingOrders',
  {
    args: { project: Schema.NonEmptyString },
    success: StandingOrders,
    error: WorkspaceError,
    staleTime: 0,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.GetStandingOrders(request)),
    ),
  )
}
