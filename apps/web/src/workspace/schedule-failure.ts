import type { WorkspaceError } from '@harness/contracts/workspace-rpc'

const texts: Partial<Record<WorkspaceError['reason'], string>> = {
  ServerOutdated: 'The Harness server is older than this page. Update it, then try again.',
  NotFound: 'This scheduled message or its thread no longer exists.',
  Busy: 'This message is already waiting to be sent.',
  InvalidInput: 'Choose a valid future time and a message.',
  ReadOnly: 'This workspace is read-only.',
  Archived: 'Unarchive the thread first.',
}

export const scheduleFailure = (reason: WorkspaceError['reason']) =>
  texts[reason] ?? 'Could not save the scheduled message. Try again.'
