import type { WorkspaceError } from '@harness/contracts/workspace-rpc'

export const captainFailureText = (reason: WorkspaceError['reason'], fallback: string) => {
  switch (reason) {
    case 'ServerOutdated':
      return 'The Harness server is older than this page. Update it, then try again.'
    case 'ReadOnly':
      return 'This workspace is read-only.'
    case 'Unauthorized':
      return 'Unlock Harness again, then try again.'
    case 'Busy':
      return 'This thread is busy. Try again in a moment.'
    default:
      return fallback
  }
}
