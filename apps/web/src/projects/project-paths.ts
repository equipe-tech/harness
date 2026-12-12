import type { ProjectTarget, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { InspectProjectTarget } from '../queries/InspectProjectTarget.ts'

export const targetInspection = {
  query: InspectProjectTarget,
  dropPrevious: true,
  debounce: '120 millis',
} as const

export const availableTarget = (target: AsyncResult.AsyncResult<ProjectTarget, WorkspaceError>) =>
  AsyncResult.isSuccess(target) && !target.waiting && !target.value.exists
    ? target.value
    : undefined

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
