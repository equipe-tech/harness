import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

export const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })

export const invalidSettings = () => new WorkspaceError({ reason: 'InvalidSettings' })

export const readOnly = () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' }))
