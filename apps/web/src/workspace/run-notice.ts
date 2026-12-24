import type { RunId } from '@harness/contracts/ids'
import type { ThreadDetail, WorkspaceError } from '@harness/contracts/workspace-rpc'

import { attachmentFailureCopy, limitNotice, uploadFailureText } from './attachment-draft.ts'
import { accountGuidance, checkoutCopy, repairableFailure } from './checkout-failure.ts'
import { threadChangeFailureText } from './components/ThreadArchive.ts'
import { settingsFailureText } from './components/ThreadModelMenu.ts'
import type { SettingsFailure } from './components/ThreadModelMenu.ts'
import { withLengthNotice } from './message-draft.ts'
import type { ThreadDraft } from './thread-draft.ts'

type Reason = WorkspaceError['reason']

const draftError: Record<NonNullable<ThreadDraft['error']>, string> = {
  ...attachmentFailureCopy,
  ...checkoutCopy,
  Unsaved: 'Message not sent. Free up browser storage or allow site data, then try again.',
  Unavailable: 'Could not confirm the send. Try again to check the same message.',
  NotFound: 'This thread no longer exists.',
  Unauthorized: 'Unlock Harness again to send a message.',
  Busy: 'This thread is already running.',
  InvalidSettings: 'Check this thread’s settings before retrying.',
  InvalidAccount: accountGuidance,
  InvalidInput: 'This message could not be accepted.',
  ReadOnly: 'This workspace is read-only.',
  BranchNameConflict: 'That branch name conflicts with an existing branch.',
  RemoteMissing: 'No Git remote points to the repository of this branch.',
  UncommittedChanges: 'Commit or stash the changes in this checkout before switching branches.',
  WorkerThread: 'A worker takes messages only from its coordinator.',
  Archived: 'This thread was archived while the message was sent. Send it again.',
  OpenRun: 'This thread has an open run.',
  DeletionChanged: 'Could not send the message. Try again.',
  ServerOutdated: 'The Harness server is older than this page. Update it, then try again.',
}

const stopError: Record<Reason, string> = {
  ...attachmentFailureCopy,
  ...checkoutCopy,
  Unavailable: 'Could not stop the run. Try again.',
  NotFound: 'This thread no longer exists.',
  Unauthorized: 'Unlock Harness again to stop the run.',
  Busy: 'Another process is changing this run. Try again in a moment.',
  InvalidSettings: 'Check this thread’s settings before retrying.',
  InvalidAccount: accountGuidance,
  InvalidInput: 'Could not stop the run. Try again.',
  ReadOnly: 'This workspace is read-only.',
  UncommittedChanges: 'Could not stop the run. Try again.',
  BranchNameConflict: 'Could not stop the run. Try again.',
  RemoteMissing: 'Could not stop the run. Try again.',
  WorkerThread: 'Could not stop the run. Try again.',
  Archived: 'Could not stop the run. Try again.',
  OpenRun: 'Could not stop the run. Try again.',
  DeletionChanged: 'Could not stop the run. Try again.',
  ServerOutdated: 'The Harness server is older than this page. Update it, then try again.',
}

type DraftState = Pick<ThreadDraft, 'message' | 'error' | 'uploadErrors' | 'images'>

type StopState = { readonly runId: RunId | null; readonly error: Reason | null }

type NoticeThread = Pick<ThreadDetail, 'runId'>

const stateNotice = (thread: NoticeThread, draft: DraftState, stop: StopState) => {
  if (stop.error !== null && stop.runId === thread.runId) {
    return stopError[stop.error]
  }

  const uploadFailure = uploadFailureText(draft.uploadErrors)

  if (uploadFailure !== undefined) {
    return uploadFailure
  }

  return draft.error === null ? limitNotice(draft) : draftError[draft.error]
}

const waitingForReconnect = ({ outbox, sending }: ThreadDraft, navigation: number) =>
  !sending &&
  outbox &&
  outbox !== 'Manual' &&
  outbox.navigation === navigation &&
  outbox.disconnected

export const outboxNotice = (draft: ThreadDraft, navigation: number) => {
  const { message, submission } = draft

  if (draft.awaitingEcho?.retry?.status === 'Retrying') {
    return withLengthNotice('Retrying the pending message…', message)
  }

  if (submission?.cancellation) {
    return withLengthNotice(
      submission.cancellation === 'Saving'
        ? 'Saving cancellation…'
        : 'Could not save the cancellation. The pending message may return after reload.',
      message,
    )
  }

  return waitingForReconnect(draft, navigation)
    ? withLengthNotice(
        'Message pending. We’ll retry once on reconnect unless you edit or cancel.',
        message,
      )
    : undefined
}

export const runNotice = (thread: NoticeThread, draft: DraftState, stop: StopState) =>
  withLengthNotice(stateNotice(thread, draft, stop), draft.message)

export const composerNotice = (
  thread: NoticeThread,
  draft: DraftState,
  stop: StopState,
  settings: SettingsFailure | null,
  archive: Reason | null,
) => {
  const recovery = repairableFailure(settings ?? draft.error)

  if (archive !== null) {
    return { recovery, notice: threadChangeFailureText(archive, 'archive') }
  }

  if (settings !== null) {
    return { recovery, notice: recovery ? undefined : settingsFailureText(settings) }
  }

  return { recovery, notice: runNotice(thread, recovery ? { ...draft, error: null } : draft, stop) }
}
