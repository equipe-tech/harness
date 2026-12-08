import { WorkspaceError } from '@harness/contracts/workspace-rpc'

export const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })
