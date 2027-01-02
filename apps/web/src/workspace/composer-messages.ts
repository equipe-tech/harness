import { InputId, ThreadId } from '@harness/contracts/ids'
import { InputAttachment } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { FileRejections, ImageKey, PickedImages } from './attachment-draft.ts'
import { ShownRow } from './components/ComposerDrawer.ts'
import { CommandName } from './composer-commands.ts'
import { Caret, Trigger } from './composer-trigger.ts'
import { ChipTarget, MessageDraft } from './message-draft.ts'
import { HistoryStep } from './prompt-history.ts'
import { DraftFailure } from './thread-draft.ts'

export const composerMessages = {
  EditedDraft: { id: ThreadId, message: MessageDraft, caret: Caret, rejected: FileRejections },
  MovedCaret: { id: ThreadId, caret: Caret },
  SteppedPromptHistory: { id: ThreadId, step: HistoryStep },
  HighlightedDrawerRow: {
    id: ThreadId,
    row: Schema.NullOr(Schema.String),
    trigger: Trigger.cases.Open,
  },
  ClosedDrawer: { id: ThreadId, trigger: Trigger.cases.Open },
  RanCommand: {
    id: ThreadId,
    name: CommandName,
    clicked: Schema.optionalKey(Schema.Literal(true)),
  },
  PickedMention: {
    id: ThreadId,
    label: Schema.NonEmptyString,
    target: ChipTarget,
    clicked: Schema.optionalKey(Schema.Literal(true)),
  },
  ChangedModelMenu: { id: ThreadId, open: Schema.Boolean },
  AddedImages: { id: ThreadId, images: PickedImages },
  UploadedImage: { id: ThreadId, key: ImageKey, attachment: InputAttachment },
  FailedImage: { id: ThreadId, key: ImageKey, reason: WorkspaceError.fields.reason },
  RemovedImage: { id: ThreadId, key: ImageKey },
  OpenedImage: { id: ThreadId, key: ImageKey },
  ClosedImage: {},
  ReplacedImage: {
    id: ThreadId,
    key: ImageKey,
    file: Schema.instanceOf(File),
    attachment: InputAttachment,
  },
  DraggedFilesIn: { id: ThreadId },
  DraggedFilesOut: {},
  EnteredDraft: { id: ThreadId, newInputId: InputId, shown: Schema.NullOr(ShownRow) },
  SubmittedDraft: { id: ThreadId, newInputId: InputId },
  SavedSubmission: { id: ThreadId, inputId: InputId, pending: Schema.Boolean },
  AcceptedDraft: { id: ThreadId, inputId: InputId },
  EchoedDraft: { id: ThreadId, inputId: InputId },
  DelayedDraftEcho: { id: ThreadId, inputId: InputId },
  DisconnectedDraft: { id: ThreadId, inputId: InputId },
  ReconnectedDraft: { id: ThreadId, inputId: InputId },
  CancelledDraftRetry: { id: ThreadId, inputId: InputId },
  SettledEditorSave: { id: ThreadId, cancellation: Schema.NullOr(InputId), saved: Schema.Boolean },
  RetryQueuedDraft: { id: ThreadId, inputId: InputId },
  RejectedDraft: {
    id: ThreadId,
    inputId: InputId,
    reason: DraftFailure,
    restoreAutosave: Schema.optionalKey(Schema.Boolean),
  },
  ElapsedDraftSaveDelay: {},
  RequestedDraftFlush: {},
}
