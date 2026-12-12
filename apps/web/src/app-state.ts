import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { InputAttachment } from '@harness/contracts/input-attachment'
import {
  ProjectChoice,
  ThreadDeletion,
  ThreadLocation,
  WorkspaceError,
  WorktreeOutcome,
} from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { ProjectSource } from './projects/project-sources.ts'
import { Preferences } from './settings/preferences.ts'
import { SettingsArea } from './settings/settings-area.ts'
import { ObservedThread, ThreadStatuses } from './settings/thread-alerts.ts'
import { ImageKey, PickedImages } from './workspace/attachment-draft.ts'
import { SidebarView } from './workspace/components/Sidebar.ts'
import {
  ArchiveAdvance,
  ArchiveChange,
  ArchiveNotice,
} from './workspace/components/ThreadArchive.ts'
import { DeletionPrompt } from './workspace/components/ThreadDeletion.ts'
import { SettingsSave } from './workspace/components/ThreadModelMenu.ts'
import { CommandName } from './workspace/composer-commands.ts'
import { Caret } from './workspace/composer-trigger.ts'
import { InlineRename } from './workspace/inline-rename.ts'
import { ChipTarget, MessageDraft } from './workspace/message-draft.ts'
import { HistoryStep } from './workspace/prompt-history.ts'
import { ThreadStep } from './workspace/sidebar-order.ts'
import { openRail, SidebarRail } from './workspace/sidebar-rail.ts'
import { DraftFailure, ThreadDraft } from './workspace/thread-draft.ts'
import { ThreadAction, ThreadActionFailure, ThreadMenu } from './workspace/thread-organization.ts'
import { closedWorkerPanel, WorkerPanel } from './workspace/worker-panel.ts'

export const AppMessage = UiSchema.TaggedEnum({
  PickedThread: { id: ThreadId },
  RestoredThreadFromHistory: { id: Schema.NullOr(ThreadId) },
  SteppedThread: { step: ThreadStep },
  StartedChat: { project: Schema.optionalKey(Schema.NonEmptyString) },
  ChangedProjectMenu: { open: Schema.Boolean },
  PickedProjectSource: { source: ProjectSource },
  ClosedProjectSource: {},
  AddedProject: { project: ProjectChoice },
  ChangedProjectOptions: { project: Schema.String, open: Schema.Boolean },
  StartedProjectRename: { project: Schema.String, name: Schema.String },
  EditedProjectName: { name: Schema.String },
  SubmittedProjectName: {},
  RenamedProject: { project: Schema.String },
  FailedProjectRename: { project: Schema.String, reason: WorkspaceError.fields.reason },
  CancelledProjectRename: {},
  OpenedProjectSettings: { project: Schema.String },
  PickedSettingsProject: { project: Schema.NullOr(Schema.String) },
  ChangedThreadMenu: { id: ThreadId, open: Schema.Boolean },
  LoadedThreadLocation: { id: ThreadId, opening: Schema.Natural, location: ThreadLocation },
  FailedThreadAction: { failure: ThreadActionFailure },
  PickedThreadAction: { id: ThreadId, action: ThreadAction },
  EditedThreadTitle: { title: Schema.String },
  SubmittedThreadTitle: {},
  RenamedThread: { id: ThreadId },
  FailedThreadRename: { id: ThreadId, reason: WorkspaceError.fields.reason },
  CancelledThreadRename: {},
  CreatedThread: { id: ThreadId },
  ListedCreatedThread: { id: ThreadId },
  SwitchedView: { view: SidebarView },
  UpdatedSidebarTime: { now: Schema.Number },
  ToggledProject: { project: Schema.String },
  ToggledSearch: {},
  ChangedSearch: { text: Schema.String },
  ToggledSidebar: {},
  ClosedSidebar: {},
  PressedEscape: {},
  EditedDraft: { id: ThreadId, message: MessageDraft, caret: Caret },
  MovedCaret: { id: ThreadId, caret: Caret },
  SteppedPromptHistory: { id: ThreadId, step: HistoryStep },
  HighlightedDrawerRow: { id: ThreadId, row: Schema.Int },
  ClosedDrawer: { id: ThreadId },
  RanCommand: { id: ThreadId, name: CommandName },
  PickedMention: { id: ThreadId, label: Schema.NonEmptyString, target: ChipTarget },
  ChangedModelMenu: { id: ThreadId, open: Schema.Boolean },
  AddedImages: { id: ThreadId, images: PickedImages },
  UploadedImage: { id: ThreadId, key: ImageKey, attachment: InputAttachment },
  FailedImage: { id: ThreadId, key: ImageKey, reason: WorkspaceError.fields.reason },
  RemovedImage: { id: ThreadId, key: ImageKey },
  DraggedFilesIn: {},
  DraggedFilesOut: {},
  SubmittedDraft: { id: ThreadId, newInputId: InputId },
  SavedSubmission: { id: ThreadId, inputId: InputId },
  AcceptedDraft: { id: ThreadId, inputId: InputId },
  RejectedDraft: {
    id: ThreadId,
    inputId: InputId,
    reason: DraftFailure,
    restoreAutosave: Schema.optionalKey(Schema.Boolean),
  },
  ElapsedDraftSaveDelay: {},
  RequestedStop: { id: ThreadId, runId: RunId },
  StoppedRun: { id: ThreadId, runId: RunId },
  FailedStop: { id: ThreadId, runId: RunId, reason: WorkspaceError.fields.reason },
  ChangedSettingsSave: { id: ThreadId, ...SettingsSave.fields },
  RequestedArchive: { id: ThreadId },
  ArchivedThread: { id: ThreadId, worktree: WorktreeOutcome },
  RequestedUnarchive: { id: ThreadId },
  UnarchivedThread: { id: ThreadId },
  FailedArchiveChange: { id: ThreadId, reason: WorkspaceError.fields.reason },
  RequestedArchiveUndo: {},
  ElapsedArchiveNotice: { sequence: Schema.Natural },
  ChangedThreadOptions: { open: Schema.Boolean },
  RequestedDelete: { id: ThreadId },
  LoadedDeletion: { id: ThreadId, impact: ThreadDeletion },
  ConfirmedDelete: {},
  DeletedThread: { id: ThreadId, worktree: WorktreeOutcome },
  FailedDelete: { id: ThreadId, reason: WorkspaceError.fields.reason },
  ClosedDeletion: {},
  ToggledWorkerTray: {},
  OpenedWorker: { id: ThreadId },
  OpenedWorkerOverview: {},
  ClosedWorkerTab: {},
  ClosedWorkerPanel: {},
  ToggledWorkerPanelSize: {},
  StartedPanelResize: { x: Schema.Number, pointer: Schema.Number },
  MovedPanelResize: { x: Schema.Number, pointer: Schema.Number },
  CancelledPanelResize: {},
  NudgedPanelWidth: { steps: Schema.Number },
  ToggledRail: {},
  StartedRailResize: { x: Schema.Number, pointer: Schema.Number },
  MovedRailResize: { x: Schema.Number, pointer: Schema.Number },
  CancelledRailResize: {},
  NudgedRailWidth: { steps: Schema.Number },
  ChangedPanelOverlay: { overlaid: Schema.Boolean },
  ChangedSidebarOverlay: { overlaid: Schema.Boolean },
  ReleasedPointer: { pointer: Schema.Number },
  CancelledPointer: { pointer: Schema.Number },
  OpenedSettings: {},
  PickedSettingsArea: { area: SettingsArea },
  ClosedSettings: {},
  ChangedPreferences: { preferences: Preferences },
  SettledPreferences: { saved: Schema.Boolean },
  ObservedThreads: { threads: Schema.Array(ObservedThread), preview: Schema.Boolean },
  ChangedAttention: { count: Schema.Natural },
  ChangedBackgroundImage: { image: Schema.NullOr(Schema.instanceOf(Blob)) },
})

export const Stop = Schema.Struct({
  runId: Schema.NullOr(RunId),
  sending: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export const idleStop = { runId: null, sending: false, error: null }

export const stopBlocksRun = (stop: typeof Stop.Type, runId: RunId | undefined) =>
  stop.sending || (stop.error === null && stop.runId === runId)

export const AppModel = Schema.Struct({
  view: SidebarView,
  sidebarNow: Schema.NullOr(Schema.Number),
  selected: Schema.NullOr(ThreadId),
  created: Schema.NullOr(ThreadId),
  collapsed: Schema.Array(Schema.String),
  search: Schema.NullOr(Schema.String),
  panelOpen: Schema.Boolean,
  composing: Schema.Boolean,
  chatProject: Schema.NullOr(Schema.String),
  chatStart: Schema.Int,
  projectMenu: Schema.Boolean,
  projectSource: Schema.NullOr(ProjectSource),
  projectOptions: Schema.NullOr(Schema.String),
  projectRename: Schema.NullOr(InlineRename),
  threadMenu: Schema.NullOr(ThreadMenu),
  threadMenuOpenings: Schema.Natural,
  threadActionFailure: Schema.NullOr(ThreadActionFailure),
  threadRename: Schema.NullOr(InlineRename),
  draggingFiles: Schema.Boolean,
  drafts: Schema.Record(Schema.String, ThreadDraft),
  unsavedDrafts: Schema.Array(ThreadId),
  stops: Schema.Record(Schema.String, Stop),
  settingsSaves: Schema.Record(Schema.String, SettingsSave),
  modelMenu: Schema.NullOr(ThreadId),
  archives: Schema.Record(Schema.String, ArchiveChange),
  archiveAdvance: Schema.NullOr(ArchiveAdvance),
  archiveNotice: Schema.NullOr(ArchiveNotice),
  threadOptions: Schema.Boolean,
  deletion: Schema.NullOr(DeletionPrompt),
  workerPanel: WorkerPanel,
  overlaidPanel: Schema.Boolean,
  overlaidSidebar: Schema.Boolean,
  rail: SidebarRail,
  settings: Schema.NullOr(SettingsArea),
  settingsProject: Schema.NullOr(Schema.String),
  preferences: Preferences,
  preferencesSaved: Schema.Boolean,
  threadStatuses: Schema.NullOr(ThreadStatuses),
  backgroundImage: Schema.NullOr(Schema.instanceOf(Blob)),
})

export type AppModel = typeof AppModel.Type

export const initialModel = (
  preferences: Preferences,
  backgroundImage: Blob | null,
  drafts: AppModel['drafts'],
): AppModel => ({
  view: 'Threads',
  sidebarNow: null,
  selected: null,
  created: null,
  collapsed: [],
  search: null,
  panelOpen: false,
  composing: false,
  chatProject: null,
  chatStart: 0,
  projectMenu: false,
  projectSource: null,
  projectOptions: null,
  projectRename: null,
  threadMenu: null,
  threadMenuOpenings: 0,
  threadActionFailure: null,
  threadRename: null,
  draggingFiles: false,
  drafts,
  unsavedDrafts: [],
  stops: {},
  settingsSaves: {},
  modelMenu: null,
  archives: {},
  archiveAdvance: null,
  archiveNotice: null,
  threadOptions: false,
  deletion: null,
  workerPanel: closedWorkerPanel,
  overlaidPanel: false,
  overlaidSidebar: false,
  rail: openRail,
  settings: null,
  settingsProject: null,
  preferences,
  preferencesSaved: true,
  threadStatuses: null,
  backgroundImage,
})
