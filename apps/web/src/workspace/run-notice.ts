import type { RunId } from '@harness/contracts/ids'
import type { ThreadDetail, WorkspaceError } from '@harness/contracts/workspace-rpc'

import { attachmentFailureCopy, limitNotice, uploadFailureText } from './attachment-draft.ts'
import { threadChangeFailureText } from './components/ThreadArchive.ts'
import { settingsFailureText } from './components/ThreadModelMenu.ts'
import type { SettingsFailure } from './components/ThreadModelMenu.ts'
import { withLengthNotice } from './message-draft.ts'
import { staleSteer } from './thread-draft.ts'
import type { ThreadDraft } from './thread-draft.ts'

type Reason = WorkspaceError['reason']

const draftError: Record<NonNullable<ThreadDraft['error']>, string> = {
  ...attachmentFailureCopy,
  Unsaved: 'Message not sent. Free up browser storage or allow site data, then try again.',
  Unavailable: 'Could not confirm the send. Try again to check the same message.',
  NotFound: 'This thread no longer exists.',
  Unauthorized: 'Unlock Harness again to send a message.',
  Busy: 'This thread is busy. Try again in a moment.',
  RunChanged: 'Message not sent. The run changed or needs an answer. Your draft was kept.',
  InvalidSettings: 'This thread’s model settings or working directory are unavailable.',
  InvalidAccount: 'This thread’s account is no longer connected.',
  InvalidInput: 'This message could not be accepted.',
  ReadOnly: 'This workspace is read-only.',
  BranchNameConflict: 'That branch name conflicts with an existing branch.',
  UncommittedChanges: 'Commit or stash the changes in this checkout before switching branches.',
  WorkerThread: 'A worker takes messages only from its coordinator.',
  Archived: 'This thread was archived while the message was sent. Send it again.',
  OpenRun: 'This thread has an open run.',
  DeletionChanged: 'Could not send the message. Try again.',
}

const stopError: Record<Reason, string> = {
  ...attachmentFailureCopy,
  Unavailable: 'Could not stop the run. Try again.',
  NotFound: 'This thread no longer exists.',
  Unauthorized: 'Unlock Harness again to stop the run.',
  Busy: 'Another process is changing this run. Try again in a moment.',
  RunChanged: 'That run is no longer active.',
  InvalidSettings: 'This thread’s model settings or working directory are unavailable.',
  InvalidAccount: 'Could not stop the run. Try again.',
  InvalidInput: 'Could not stop the run. Try again.',
  ReadOnly: 'This workspace is read-only.',
  UncommittedChanges: 'Could not stop the run. Try again.',
  BranchNameConflict: 'Could not stop the run. Try again.',
  WorkerThread: 'Could not stop the run. Try again.',
  Archived: 'Could not stop the run. Try again.',
  OpenRun: 'Could not stop the run. Try again.',
  DeletionChanged: 'Could not stop the run. Try again.',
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

export const outboxNotice = (draft: ThreadDraft, navigation: number, thread: ThreadDetail) => {
  const { outbox, sending, message, submission } = draft

  if (staleSteer(thread, draft)) {
    return withLengthNotice(
      'The run changed. This message cannot be retried. Cancel the pending retry to keep editing.',
      message,
    )
  }

  if (submission?.cancellation) {
    return withLengthNotice(
      submission.cancellation === 'Saving'
        ? 'Saving cancellation…'
        : 'Could not save the cancellation. The pending message may return after reload.',
      message,
    )
  }

  return !sending &&
    outbox &&
    outbox !== 'Manual' &&
    outbox.navigation === navigation &&
    outbox.disconnected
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
  if (archive !== null) {
    return threadChangeFailureText(archive, 'archive')
  }

  return settings === null ? runNotice(thread, draft, stop) : settingsFailureText(settings)
}
