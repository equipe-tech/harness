import type { PullRequestError } from '@harness/contracts/pull-request'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'

const reasons: Partial<Record<WorkspaceError['reason'], string>> = {
  ReadOnly: 'This workspace is read-only.',
  NotFound: 'This thread or pull request no longer exists.',
  Archived: 'This thread is archived.',
  Busy: 'Harness is busy. Try again.',
}

export const requestFailure = (error: WorkspaceError | PullRequestError) =>
  error._tag === 'PullRequestError'
    ? error.detail
    : (reasons[error.reason] ?? 'Harness or GitHub did not answer. Try again.')
