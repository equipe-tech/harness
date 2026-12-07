import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { AttachmentId, InputAttachment } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { SelectedFiles } from './workspace/attachment-draft.ts'
import { SidebarView } from './workspace/components/Sidebar.ts'
import { SettingsSave } from './workspace/components/ThreadModelMenu.ts'

export const AppMessage = UiSchema.TaggedEnum({
  PickedThread: { id: ThreadId },
  StartedChat: {},
  CreatedThread: { id: ThreadId },
  SwitchedView: { view: SidebarView },
  UpdatedSidebarTime: { now: Schema.Number },
  ToggledProject: { project: Schema.String },
  ToggledSearch: {},
  ChangedSearch: { text: Schema.String },
  ToggledSidebar: {},
  ClosedSidebar: {},
  PressedEscape: {},
  EditedDraft: { id: ThreadId, text: Schema.String },
  PickedAttachments: { id: ThreadId, files: SelectedFiles },
  UploadedAttachments: { id: ThreadId, attachments: Schema.Array(InputAttachment) },
  FailedAttachments: { id: ThreadId, reason: WorkspaceError.fields.reason },
  RemovedAttachment: { id: ThreadId, attachmentId: AttachmentId },
  SubmittedDraft: { id: ThreadId, newInputId: InputId },
  AcceptedDraft: { id: ThreadId, inputId: InputId },
  RejectedDraft: { id: ThreadId, inputId: InputId, reason: WorkspaceError.fields.reason },
  RequestedStop: { id: ThreadId, runId: RunId },
  StoppedRun: { id: ThreadId, runId: RunId },
  FailedStop: { id: ThreadId, runId: RunId, reason: WorkspaceError.fields.reason },
  ChangedSettingsSave: { id: ThreadId, ...SettingsSave.fields },
})

export const Stop = Schema.Struct({
  runId: Schema.NullOr(RunId),
  sending: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export const idleStop = { runId: null, sending: false, error: null }
