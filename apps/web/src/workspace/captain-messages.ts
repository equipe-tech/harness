import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

export const captainMessages = {
  OpenedCaptainChat: { project: Schema.NonEmptyString },
  OpenedCaptainThread: { id: ThreadId },
  ClosedCaptainArchive: {},
  SettledCaptainSave: { inputId: InputId, saved: Schema.Boolean },
  RejectedCaptain: { inputId: InputId, reason: WorkspaceError.fields.reason },
  ReopenedCaptain: { inputId: Schema.String },
  DismissedCaptain: { inputId: Schema.String },
}
