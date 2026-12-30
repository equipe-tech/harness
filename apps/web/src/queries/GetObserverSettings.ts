import { ObserverSettings } from '@harness/contracts/project-decisions'
import { ModelChoice, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { requireServerSupport, workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetObserverSettings extends Query.Service<GetObserverSettings>()(
  'settings/GetObserverSettings',
  {
    args: {},
    success: ObserverSettings,
    error: WorkspaceError,
    staleTime: 0,
    idleTimeToLive: 0,
  },
) {
  static readonly layer = this.toLayer(
    workspaceCall((client) => () => requireServerSupport(client.GetObserverSettings())),
  )
}

export class GetObserverModels extends Query.Service<GetObserverModels>()(
  'settings/GetObserverModels',
  {
    args: {},
    success: Schema.Array(ModelChoice),
    error: WorkspaceError,
    staleTime: 0,
  },
) {
  static readonly layer = this.toLayer(
    workspaceCall(
      (client) => () =>
        client
          .GetThreadOptions({ includeAccounts: false })
          .pipe(Effect.map(({ models }) => models)),
    ),
  )
}
