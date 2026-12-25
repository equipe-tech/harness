import type { WorkspaceError } from '@harness/contracts/workspace-rpc'

export const projectFailureText = (reason: WorkspaceError['reason'], fallback: string) => {
  switch (reason) {
    case 'ReadOnly':
      return 'This workspace is read-only.'
    case 'NotFound':
      return 'This project is no longer listed.'
    default:
      return fallback
  }
}
