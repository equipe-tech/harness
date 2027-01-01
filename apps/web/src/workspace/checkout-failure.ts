import { CheckoutFailure } from '@harness/contracts/workspace-repair'
import { Schema } from 'effect'

export const isCheckoutFailure = Schema.is(CheckoutFailure)

export const checkoutCopy: Record<CheckoutFailure, string> = {
  WorkingDirectoryMissing: 'The working folder is missing. Check its location or reconnect it.',
  RepositoryUnavailable: 'The Git repository is unavailable. Check its location and access.',
  WorktreeMissing: 'The worktree is missing. Restore it or reconnect an existing checkout.',
  WorktreeConflict: 'The worktree does not match this thread. Check the path and branch.',
  RemoteUnavailable: 'Could not fetch the branch. Check the remote and your access.',
  RemoteBranchMissing: 'The original branch is not on the remote. Choose another recovery source.',
  BranchMissing: 'The branch is missing. Check the repository or choose a recovery source.',
  PermissionDenied: 'Harness can’t access the checkout. Check folder permissions.',
  InsufficientDiskSpace: 'There isn’t enough disk space. Free up space on the server.',
  ModelUnavailable:
    'This model is unavailable. Check Settings > Providers or choose another model.',
}

export const projectFailureCopy = {
  AmbiguousProject: 'More than one project points to this repository.',
  OriginMismatch: 'The project’s origin does not match the selected repository.',
}

export const accountGuidance =
  'This account is disconnected. Reconnect it in Settings > Providers or choose another account.'

export const checkoutFailureText = (reason: string) =>
  isCheckoutFailure(reason) ? checkoutCopy[reason] : undefined

export const repairableFailure = (reason: string | null) =>
  reason !== null && isCheckoutFailure(reason) && reason !== 'ModelUnavailable' ? reason : undefined
