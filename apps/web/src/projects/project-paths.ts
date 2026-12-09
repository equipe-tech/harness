import type { WorkspaceError } from '@harness/contracts/workspace-rpc'

export const folderOf = (folder: string) => (folder.endsWith('/') ? folder : `${folder}/`)

export const addFailureText = (reason: WorkspaceError['reason']) => {
  switch (reason) {
    case 'InvalidInput':
      return 'This folder is no longer available.'
    case 'ReadOnly':
      return 'This workspace is read-only.'
    case 'Unauthorized':
      return 'Unlock Harness again to add a project.'
    default:
      return 'Could not add this folder. Try again.'
  }
}
