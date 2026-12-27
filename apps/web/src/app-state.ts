import { DesktopUpdateInstallResult, DesktopUpdateState } from '@harness/contracts/desktop-update'
import { GitHubRemote } from '@harness/contracts/github-links'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { InputAttachment } from '@harness/contracts/input-attachment'
import { PullRequestBadge } from '@harness/contracts/pull-request'
import {
  ArchiveReceipt,
  CreateThread,
  ProjectChoice,
  ThreadDeletion,
  ThreadLocation,
  WorkspaceError,
  WorktreeOutcome,
} from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { UpdateAction } from './desktop-update-status.ts'
import { DesktopUpdate } from './desktop-updates.ts'
import { ProjectSource } from './projects/project-sources.ts'
import { OpenAlert } from './settings/announce-thread.ts'
import { NotificationPreferences, Preferences } from './settings/preferences.ts'
import { QuotaNotice } from './settings/quota-alerts.ts'
import { SettingsArea } from './settings/settings-area.ts'
import { ThreadStatuses } from './settings/thread-alerts.ts'
import { FileRejections, ImageKey, PickedImages } from './workspace/attachment-draft.ts'
import { CommandRemoval, CommandSnapshot, CommandTarget } from './workspace/background-commands.ts'
import type { CommandList } from './workspace/background-commands.ts'
import { bulkThreadMessages, BulkThreads } from './workspace/bulk-threads.ts'
import { ShownRow } from './workspace/components/ComposerDrawer.ts'
import {
  ArchiveChange,
  ArchiveNotice,
  ArchiveRecovery,
} from './workspace/components/ThreadArchive.ts'
import { DeletionPrompt } from './workspace/components/ThreadDeletion.ts'
import { SettingsSave } from './workspace/components/ThreadModelMenu.ts'
import { CommandName } from './workspace/composer-commands.ts'
import { Caret, Trigger } from './workspace/composer-trigger.ts'
import { FinishedList } from './workspace/finished-fold.ts'
import { inboxFields, inboxMessages, initialInbox } from './workspace/inbox.ts'
import { InlineRename } from './workspace/inline-rename.ts'
import { LifecycleBatch, lifecycleMessages } from './workspace/lifecycle-actions.ts'
import { ChipTarget, MessageDraft } from './workspace/message-draft.ts'
import {
  DraftSave,
  GroupDraft,
  NewChatDraft,
  restoredGroupDrafts,
} from './workspace/new-chat-draft.ts'
import { HistoryStep } from './workspace/prompt-history.ts'
import { pullRequestMessages } from './workspace/pull-request-messages.ts'
import { pullRequestPageMessages } from './workspace/pull-request-page-messages.ts'
import { emptyPullRequestPanel, PullRequestPanel } from './workspace/pull-request-state.ts'
import {
  sidebarGroupMessages,
  sidebarGroupFields,
  initialSidebarGroups,
} from './workspace/sidebar-groups.ts'
import { ThreadStep } from './workspace/sidebar-order.ts'
import { openRail, SidebarRail } from './workspace/sidebar-rail.ts'
import {
  initialSidebarViews,
  sidebarViewFields,
  sidebarViewMessages,
} from './workspace/sidebar-views.ts'
import { HeldUnread, ThreadChange } from './workspace/thread-changes.ts'
import { DraftFailure, PendingMessage, ThreadDraft } from './workspace/thread-draft.ts'
import {
  ThreadAction,
  ThreadActionFailure,
  ThreadMenu,
  ThreadSubmenu,
} from './workspace/thread-organization.ts'
import { closedWorkerPanel, WorkerPanel } from './workspace/worker-panel.ts'

export const AppMessage = UiSchema.TaggedEnum({
  ...sidebarGroupMessages,
  ...bulkThreadMessages,
  ...lifecycleMessages,
  ...inboxMessages,
  ...sidebarViewMessages,
  ...pullRequestMessages,
  PickedThread: { id: ThreadId, from: Schema.optionalKey(ThreadId) },
  HoveredThread: { id: Schema.NullOr(ThreadId) },
  ExpiredPreviousThread: { id: ThreadId },
  RestoredThreadFromHistory: { id: Schema.NullOr(ThreadId) },
  SteppedThread: { step: ThreadStep },
  StartedChat: {
    project: Schema.optionalKey(Schema.NonEmptyString),
    group: Schema.optionalKey(Schema.NonEmptyString),
  },
  OpenedBranchChat: {
    project: Schema.NonEmptyString,
    branch: Schema.NonEmptyString,
    repository: Schema.optionalKey(GitHubRemote),
  },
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
  ChangedThreadSubmenu: { id: ThreadId, submenu: ThreadSubmenu, open: Schema.Boolean },
  LoadedThreadLocation: { id: ThreadId, opening: Schema.Natural, location: ThreadLocation },
  FailedThreadAction: { failure: ThreadActionFailure },
  PickedThreadAction: { id: ThreadId, action: ThreadAction },
  EditedThreadTitle: { title: Schema.String },
  SubmittedThreadTitle: {},
  SettledThreadChange: {
    sequence: Schema.Natural,
    error: Schema.NullOr(WorkspaceError.fields.reason),
  },
  ReflectedThreadChange: { sequence: Schema.Natural },
  ExpiredThreadChange: { sequence: Schema.Natural, sending: Schema.Boolean },
  CancelledThreadRename: {},
  SubmittedChat: {
    inputId: InputId,
    start: Schema.optionalKey(Schema.Natural),
    request: Schema.optionalKey(CreateThread),
  },
  RejectedGroupChat: {
    draft: NewChatDraft,
    revision: Schema.Natural,
    reason: WorkspaceError.fields.reason,
  },
  FailedChatSubmission: { inputId: InputId },
  DiscardedGroupDraft: {
    project: Schema.NonEmptyString,
    group: Schema.NonEmptyString,
    revision: Schema.Natural,
  },
  SettledNewChatSave: {
    revision: Schema.Natural,
    saved: Schema.Boolean,
    key: Schema.optionalKey(Schema.String),
    newerKept: Schema.optionalKey(Schema.Literal(true)),
  },
  ChangedNewChatDraft: {
    draft: Schema.NullOr(NewChatDraft),
    start: Schema.optionalKey(Schema.Natural),
  },
  CreatedThread: {
    id: ThreadId,
    pending: PendingMessage,
    submitted: Schema.optionalKey(Schema.Struct({ key: Schema.String, revision: Schema.Natural })),
  },
  RetriedStartup: { id: ThreadId, inputId: InputId, revision: Schema.Natural },
  FailedStartupRetry: {
    id: ThreadId,
    revision: Schema.Natural,
    reason: WorkspaceError.fields.reason,
  },
  ListedCreatedThread: { id: ThreadId },
  UpdatedSidebarTime: { now: Schema.Number },
  ToggledProject: { project: Schema.String },
  ToggledSearch: {},
  ChangedSearch: { text: Schema.String },
  ToggledSidebar: {},
  ClosedSidebar: {},
  PressedEscape: {},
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
  DraggedFilesIn: {},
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
  SettledDraftCancellation: { id: ThreadId, inputId: InputId, saved: Schema.Boolean },
  RetryQueuedDraft: { id: ThreadId, inputId: InputId },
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
  RequestedArchive: { id: ThreadId, completedRevision: Schema.optionalKey(Schema.NonEmptyString) },
  ArchivedThread: {
    id: ThreadId,
    ...ArchiveReceipt.fields,
    sequence: Schema.Natural,
    advance: Schema.NullOr(
      Schema.Struct({
        project: Schema.NonEmptyString,
        next: Schema.NullOr(ThreadId),
        navigation: Schema.Natural,
      }),
    ),
  },
  RequestedUnarchive: { id: ThreadId },
  UnarchivedThread: { id: ThreadId, revision: Schema.Natural },
  FailedArchiveChange: { id: ThreadId, reason: WorkspaceError.fields.reason },
  ReflectedArchives: {},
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
  ToggledCommandTray: {},
  ReceivedCommands: CommandSnapshot.fields,
  RetriedCommands: {},
  RequestedCommandDeletion: { id: ThreadId, target: CommandTarget },
  FailedCommandDeletion: { id: ThreadId, target: CommandTarget, request: Schema.Natural },
  OpenedCommand: { target: CommandTarget },
  ClosedCommandTab: {},
  OpenedWorker: { id: ThreadId },
  OpenedWorkerOverview: {},
  ToggledFinished: { list: FinishedList },
  FocusedOverviewRow: { row: Schema.NullOr(Schema.String) },
  ...pullRequestPageMessages,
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
  OpenedServerSettings: {},
  PickedSettingsArea: { area: SettingsArea },
  ClosedSettings: {},
  ChangedUsageDialog: { open: Schema.Boolean },
  ChangedPreferences: { preferences: Preferences },
  ChangedSystemDark: { dark: Schema.Boolean },
  SyncedNotifications: { notifications: NotificationPreferences },
  SettledPreferences: { saved: Schema.Boolean, editedAttention: Schema.Boolean },
  ChangedWindowFocus: { focused: Schema.Boolean },
  ChangedVisibility: { visible: Schema.Boolean },
  OpenedAlert: { key: Schema.String },
  DismissedAlert: { key: Schema.String },
  ObservedQuota: QuotaNotice.fields,
  ObservedThreads: {},
  ChangedAttention: { count: Schema.Natural },
  ChangedBackgroundImage: { image: Schema.NullOr(Schema.instanceOf(Blob)) },
  ReceivedDesktopUpdate: { state: DesktopUpdateState, initial: Schema.Boolean },
  RequestedDesktopUpdate: { action: UpdateAction },
  SettledUpdateCheck: {},
  SettledUpdateInstall: {
    version: Schema.String,
    result: Schema.NullOr(DesktopUpdateInstallResult),
  },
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
  lifecycleBatch: Schema.NullOr(LifecycleBatch),
  lifecycleRequest: Schema.Natural,
  bulkThreads: Schema.NullOr(BulkThreads),
  bulkThreadSequence: Schema.Natural,
  ...sidebarGroupFields,
  ...inboxFields,
  ...sidebarViewFields,
  sidebarNow: Schema.NullOr(Schema.Number),
  selected: Schema.NullOr(ThreadId),
  hoveredThread: Schema.NullOr(ThreadId),
  previousThread: Schema.NullOr(ThreadId),
  threadGeneration: Schema.Natural,
  created: Schema.NullOr(ThreadId),
  collapsed: Schema.Array(Schema.String),
  search: Schema.NullOr(Schema.String),
  panelOpen: Schema.Boolean,
  composing: Schema.Boolean,
  chatProject: Schema.NullOr(Schema.String),
  chatGroup: Schema.NullOr(Schema.String),
  chatStart: Schema.Int,
  creating: Schema.NullOr(InputId),
  startupRetries: Schema.Record(
    Schema.String,
    Schema.Struct({
      revision: Schema.Natural,
      status: Schema.Union([Schema.Literal('Pending'), WorkspaceError.fields.reason]),
    }),
  ),
  newChatDraft: Schema.NullOr(NewChatDraft),
  newChatRevision: Schema.Natural,
  newChatSave: DraftSave,
  groupDrafts: Schema.Record(Schema.String, GroupDraft),
  projectMenu: Schema.Boolean,
  projectSource: Schema.NullOr(ProjectSource),
  projectOptions: Schema.NullOr(Schema.String),
  projectRename: Schema.NullOr(InlineRename),
  threadMenu: Schema.NullOr(ThreadMenu),
  threadMenuOpenings: Schema.Natural,
  threadActionFailure: Schema.NullOr(ThreadActionFailure),
  threadRename: Schema.NullOr(InlineRename),
  threadChanges: Schema.Array(ThreadChange),
  threadChangeSequence: Schema.Natural,
  heldUnread: Schema.NullOr(HeldUnread),
  draggingFiles: Schema.Boolean,
  drafts: Schema.Record(Schema.String, ThreadDraft),
  unsavedDrafts: Schema.Array(ThreadId),
  stops: Schema.Record(Schema.String, Stop),
  settingsSaves: Schema.Record(Schema.String, SettingsSave),
  modelMenu: Schema.NullOr(ThreadId),
  archives: Schema.Record(Schema.String, ArchiveChange),
  archiveRecovery: Schema.NullOr(ArchiveRecovery),
  manualNavigation: Schema.Natural,
  archiveSequence: Schema.Natural,
  lastArchiveSuccess: Schema.Natural,
  archiveNotice: Schema.NullOr(ArchiveNotice),
  threadOptions: Schema.Boolean,
  deletion: Schema.NullOr(DeletionPrompt),
  commandList: Schema.NullOr(CommandSnapshot),
  commandRemovals: Schema.Array(CommandRemoval),
  commandAttempt: Schema.Natural,
  commandRequest: Schema.Natural,
  workerPanel: WorkerPanel,
  pullRequestBadges: Schema.Record(Schema.String, PullRequestBadge),
  pullRequests: PullRequestPanel,
  overlaidPanel: Schema.Boolean,
  overlaidSidebar: Schema.Boolean,
  rail: SidebarRail,
  settings: Schema.NullOr(SettingsArea),
  settingsProject: Schema.NullOr(Schema.String),
  preferences: Preferences,
  systemDark: Schema.NullOr(Schema.Boolean),
  pendingPreferenceSaves: Schema.Natural,
  pendingAttentionSaves: Schema.Natural,
  preferencesSaved: Schema.Boolean,
  usageDialogOpen: Schema.Boolean,
  focused: Schema.Boolean,
  visible: Schema.Boolean,
  openAlerts: Schema.Array(OpenAlert),
  threadStatuses: Schema.NullOr(ThreadStatuses),
  backgroundImage: Schema.NullOr(Schema.instanceOf(Blob)),
  desktopUpdate: Schema.NullOr(DesktopUpdate),
})

export type AppModel = typeof AppModel.Type

export const startupRetry = (
  retries: AppModel['startupRetries'],
  id: ThreadId,
  revision: number | undefined,
) => {
  const retry = retries[id]

  return retry?.revision === revision ? retry?.status : undefined
}

export const foreground = (model: AppModel) => model.focused && model.visible

export const commandListFor = (
  { commandList, commandRemovals }: AppModel,
  id: ThreadId,
): CommandList | null =>
  commandList?.id === id
    ? { ...commandList, removals: commandRemovals.filter((item) => item.threadId === id) }
    : null

export const initialModel = (
  preferences: Preferences,
  backgroundImage: Blob | null,
  drafts: AppModel['drafts'],
  newChatDraft: NewChatDraft | null = null,
  groupDrafts: ReadonlyArray<NewChatDraft> = [],
): AppModel => ({
  lifecycleBatch: null,
  lifecycleRequest: 0,
  bulkThreads: null,
  bulkThreadSequence: 0,
  ...initialSidebarViews,
  ...initialSidebarGroups,
  ...initialInbox,
  sidebarNow: null,
  selected: null,
  hoveredThread: null,
  previousThread: null,
  threadGeneration: 0,
  created: null,
  collapsed: [],
  search: null,
  panelOpen: false,
  composing: false,
  chatProject: null,
  chatGroup: null,
  chatStart: 0,
  creating: null,
  startupRetries: {},
  newChatDraft: newChatDraft?.group === undefined ? newChatDraft : null,
  groupDrafts: restoredGroupDrafts(groupDrafts),
  newChatRevision: 0,
  newChatSave: 'Saved',
  projectMenu: false,
  projectSource: null,
  projectOptions: null,
  projectRename: null,
  threadMenu: null,
  threadMenuOpenings: 0,
  threadActionFailure: null,
  threadRename: null,
  threadChanges: [],
  threadChangeSequence: 0,
  heldUnread: null,
  draggingFiles: false,
  drafts,
  unsavedDrafts: [],
  stops: {},
  settingsSaves: {},
  modelMenu: null,
  archives: {},
  archiveRecovery: null,
  manualNavigation: 0,
  archiveSequence: 0,
  lastArchiveSuccess: 0,
  archiveNotice: null,
  threadOptions: false,
  deletion: null,
  commandList: null,
  commandRemovals: [],
  commandAttempt: 0,
  commandRequest: 0,
  workerPanel: closedWorkerPanel,
  pullRequestBadges: {},
  pullRequests: emptyPullRequestPanel,
  overlaidPanel: false,
  overlaidSidebar: false,
  rail: openRail,
  settings: null,
  settingsProject: null,
  preferences,
  systemDark: null,
  pendingPreferenceSaves: 0,
  pendingAttentionSaves: 0,
  preferencesSaved: true,
  usageDialogOpen: false,
  focused: true,
  visible: true,
  openAlerts: [],
  threadStatuses: null,
  backgroundImage,
  desktopUpdate: null,
})
