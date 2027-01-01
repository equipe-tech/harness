import type { NewChat } from '@harness/contracts/workspace-rpc'
import { Context } from 'effect'

import type { WatchedWorkspace } from './WorkspaceClient.ts'

export const EnvironmentProjection = Context.Reference<
  | {
      readonly remote: boolean
      readonly workspace: (workspace: typeof WatchedWorkspace.Type) => void
      readonly projects: (data: NewChat) => void
    }
  | undefined
>('workspace/EnvironmentProjection', { defaultValue: () => undefined })
