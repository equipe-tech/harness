import type { WorkspaceError } from './workspace-error.ts'

const failures: Partial<Record<WorkspaceError['reason'], string>> = {
  Archived: 'The thread is archived.',
  BranchMissing: 'The base branch does not exist.',
  BranchNameConflict: 'The branch name conflicts with an existing branch.',
  InvalidSettings: 'The model, its settings or the project instructions are not available.',
  NotFound: 'The project, checkout or thread no longer exists.',
  RemoteBranchMissing: 'The base branch is not on its remote.',
  RemoteMissing: 'The project no longer has the Git remote of the base branch.',
  RepositoryUnavailable:
    'Git could not read the repository. Check its folder and the GitHub login or SSH key of the server.',
  RemoteUnavailable: 'The base branch could not be fetched from its remote.',
  Unauthorized: 'Thread coordination is off or no longer allows this request.',
}

export const requestFailureText = (reason: WorkspaceError['reason']) =>
  failures[reason] ?? 'The server could not complete this request.'
