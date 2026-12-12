import { Schema } from 'effect'
import { Rpc, RpcGroup, RpcMiddleware } from 'effect/rpc'

import { Checkout, ProjectCheckout } from './checkout.ts'
import { GitHubSignIn, GitHubStatus } from './github-connection.ts'
import { GitHubPreview, GitHubRemote, GitHubTarget } from './github-links.ts'
import { CloneProgress, CloneRepository, GitHubRepositoryList } from './github-repositories.ts'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from './ids.ts'
import {
  AttachmentContent,
  AttachmentId,
  AttachmentName,
  AttachmentUpload,
  InputAttachment,
} from './input-attachment.ts'
import { ListSkills, SearchFiles, SkillSummary } from './mention-sources.ts'
import { Mention } from './mention.ts'
import { CreateProject, GitHubOrganizations, ProjectCreation } from './project-creation.ts'
import {
  FolderPath,
  ProjectChoice,
  ProjectDefaults,
  ProjectFolder,
  ProjectName,
  ProjectNamingChange,
  ProjectNamingSettings,
  ProjectSummary,
  ProjectTarget,
} from './project-folders.ts'
import {
  AccountChoice,
  AccountSignIn,
  AccountTarget,
  ProviderName,
  ProviderUsage,
} from './provider-account.ts'
import { Quota } from './provider-quota.ts'
import { QuestionReply, Questions } from './question.ts'
import { ArchiveThread, UnarchiveThread } from './thread-archive.ts'
import { ThreadDeletion, WorktreeOutcome } from './thread-deletion.ts'
import {
  RecordedAt,
  RetriedFailure,
  RunFailure,
  ThreadEvent,
  ThreadSequence,
} from './thread-event.ts'
import { inputContent, SubmitThreadInput } from './thread-input.ts'
import { RunUsage, ThreadMeters } from './thread-meters.ts'
import { ThreadLocation, ThreadTitle } from './thread-organization.ts'
import { ThreadSettingsError, UpdateThreadSettings } from './thread-settings.ts'
import { WorkspaceError } from './workspace-error.ts'

const ThreadStatus = Schema.Literals(['Running', 'Waiting', 'Failed', 'Done', 'Idle'])

const ThreadFailure = Schema.Struct({
  ...RunFailure.fields,
  reason: Schema.Union([
    RunFailure.fields.reason,
    Schema.Literals(['RunInterrupted', 'RunActivityUnavailable']),
  ]),
})

const PendingQuestion = Schema.Struct({
  runId: RunId,
  toolCallId: ToolCallId,
  questions: Questions,
})

export type PendingQuestion = typeof PendingQuestion.Type

export const ThreadSummary = Schema.Struct({
  id: ThreadId,
  project: Schema.NonEmptyString,
  projectName: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  provider: ProviderName,
  status: ThreadStatus,
  lastActivityAt: RecordedAt,
  runStartedAt: Schema.optionalKey(RecordedAt),
  coordinator: Schema.optionalKey(ThreadId),
  archivedAt: Schema.optionalKey(Schema.Natural),
  pinnedAt: Schema.optionalKey(Schema.Natural),
})

export type ThreadSummary = typeof ThreadSummary.Type

const ToolKind = Schema.Literals([
  'Command',
  'CommandSession',
  'Read',
  'Edit',
  'Search',
  'Files',
  'Recall',
  'BranchRename',
  'Script',
  'Question',
  'Task',
  'WorkerMessage',
  'Other',
])

const ToolStatus = Schema.Literals([
  'Running',
  'Waiting',
  'Completed',
  'Failed',
  'Cancelled',
  'Interrupted',
])

const WorkStep = Schema.TaggedUnion({
  Thought: { sequence: ThreadSequence, text: Schema.String },
  Tool: {
    sequence: ThreadSequence,
    kind: ToolKind,
    name: Schema.String,
    target: Schema.String,
    status: ToolStatus,
    changes: Schema.optionalKey(Schema.Struct({ added: Schema.Natural, removed: Schema.Natural })),
    startedAt: RecordedAt,
    finishedAt: RecordedAt,
  },
  Retry: {
    sequence: ThreadSequence,
    reason: RetriedFailure,
    attempt: Schema.Int.check(Schema.isGreaterThan(0)),
    retryAt: Schema.Natural,
  },
  Compaction: { sequence: ThreadSequence },
  Instructions: { sequence: ThreadSequence, paths: Schema.Array(Schema.NonEmptyString) },
  WorkerQuestion: { sequence: ThreadSequence, text: Schema.String },
})

export type WorkStep = typeof WorkStep.Type

const TimelineEntry = Schema.TaggedUnion({
  Message: {
    sequence: ThreadSequence,
    role: Schema.Literals(['User', 'Assistant']),
    text: Schema.String,
    final: Schema.optionalKey(Schema.Literal(true)),
    runUsage: Schema.optionalKey(RunUsage),
    attachments: Schema.optionalKey(Schema.Array(InputAttachment)),
    mentions: Schema.optionalKey(Schema.Array(Mention)),
    sentAt: RecordedAt,
  },
  Answer: {
    sequence: ThreadSequence,
    questions: Schema.Array(Schema.String),
    reply: Schema.Union([QuestionReply, Schema.TaggedStruct('Text', { text: Schema.String })]),
  },
  AttachmentsWithheld: { sequence: ThreadSequence, names: Schema.Array(AttachmentName) },
  Work: {
    sequence: ThreadSequence,
    steps: Schema.Array(WorkStep),
    open: Schema.Boolean,
    startedAt: RecordedAt,
    finishedAt: RecordedAt,
  },
  RunStopped: {
    sequence: ThreadSequence,
    cause: Schema.Literals(['Cancelled', 'Paused', 'Failed']),
    reason: Schema.optionalKey(RunFailure.fields.reason),
  },
  RunContinued: { sequence: ThreadSequence },
})

export type TimelineEntry = typeof TimelineEntry.Type

export const ThreadDetail = Schema.Struct({
  ...ThreadSummary.fields,
  timeline: Schema.Array(TimelineEntry),
  workers: Schema.optionalKey(Schema.Array(ThreadId)),
  runningTools: Schema.optionalKey(Schema.Array(ToolKind)),
  streaming: Schema.optionalKey(Schema.String),
  cwd: Schema.optionalKey(Schema.NonEmptyString),
  model: Schema.String,
  imageInput: Schema.optionalKey(Schema.Boolean),
  thinking: Schema.String,
  speed: Schema.String,
  account: Schema.optionalKey(Schema.NonEmptyString),
  host: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  draft: Schema.optionalKey(Schema.String),
  sequence: Schema.Natural,
  runId: Schema.optionalKey(RunId),
  runStartedAt: RecordedAt,
  runUsage: Schema.optionalKey(RunUsage),
  stopSequence: Schema.optionalKey(ThreadSequence),
  failure: Schema.optionalKey(ThreadFailure),
  pendingQuestion: Schema.optionalKey(PendingQuestion),
  meters: Schema.optionalKey(ThreadMeters),
})

export type ThreadDetail = typeof ThreadDetail.Type

export const ThreadFrame = Schema.TaggedUnion({
  Detail: { thread: ThreadDetail },
  Streaming: { from: Schema.Natural, text: Schema.String },
})

export type ThreadFrame = typeof ThreadFrame.Type

export const Workspace = Schema.Struct({
  threads: Schema.Array(ThreadSummary),
  preview: Schema.Boolean,
  archiveRevision: Schema.optionalKey(Schema.Natural),
})

export type Workspace = typeof Workspace.Type

export { WorkspaceError } from './workspace-error.ts'

export { ArchiveResult, UnarchiveResult } from './thread-archive.ts'

export { ThreadDeletion, WorktreeLoss, WorktreeOutcome } from './thread-deletion.ts'

export { hasInputContent, SubmitThreadInput, threadInputLength } from './thread-input.ts'

export { ThreadLocation, threadTitleLimit } from './thread-organization.ts'

export const ModelChoice = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  provider: ThreadSummary.fields.provider,
  thinkingLevels: Schema.Array(Schema.NonEmptyString),
  speeds: Schema.Array(Schema.NonEmptyString),
  imageInput: Schema.optionalKey(Schema.Boolean),
  contextWindow: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
})

export type ModelChoice = typeof ModelChoice.Type

export const NewChat = Schema.Struct({
  quotas: Schema.Struct({ Claude: Schema.optionalKey(Quota), Codex: Schema.optionalKey(Quota) }),
  host: Schema.NonEmptyString,
  projects: Schema.Array(ProjectChoice),
  models: Schema.Array(ModelChoice),
  accounts: Schema.Array(AccountChoice),
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  speed: Schema.NonEmptyString,
})

export type NewChat = typeof NewChat.Type

export const CreateThread = Schema.Struct({
  inputId: SubmitThreadInput.fields.inputId,
  text: SubmitThreadInput.fields.text,
  attachmentIds: SubmitThreadInput.fields.attachmentIds,
  mentions: SubmitThreadInput.fields.mentions,
  project: Schema.NonEmptyString,
  checkout: Checkout,
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  speed: Schema.NonEmptyString,
  account: Schema.optionalKey(Schema.NonEmptyString),
}).check(inputContent)

export type CreateThread = typeof CreateThread.Type

export { Checkout, ProjectCheckout } from './checkout.ts'

export {
  ProjectChoice,
  ProjectDefaults,
  ProjectFolder,
  ProjectName,
  ProjectNamingSettings,
  ProjectSummary,
  ProjectTarget,
  projectNameLimit,
} from './project-folders.ts'

export const ThreadOutput = Schema.TaggedUnion({
  EventAppended: { event: ThreadEvent },
  TextDelta: { runId: RunId, responseId: ResponseId, text: Schema.String },
})

export type ThreadOutput = typeof ThreadOutput.Type

export const FollowThread = Schema.Struct({
  id: ThreadId,
  after: Schema.Natural,
  resume: Schema.Boolean,
})

export type FollowThread = typeof FollowThread.Type

export const workspaceRpcPath = '/rpc/'
export const workspaceUploadPath = '/rpc/upload-attachment/'
export const workspaceSocketPath = '/live'

export class WorkspaceAccess extends RpcMiddleware.Service<WorkspaceAccess>()('WorkspaceAccess', {
  error: WorkspaceError,
}) {}

const UploadAttachment = Rpc.make('UploadAttachment', {
  payload: AttachmentUpload,
  success: InputAttachment,
  error: WorkspaceError,
})

export const WorkspaceUploadRpc = RpcGroup.make(UploadAttachment).middleware(WorkspaceAccess)

export const WorkspaceRpc = RpcGroup.make(
  Rpc.make('GetThread', {
    payload: { id: ThreadId },
    success: ThreadDetail,
    error: WorkspaceError,
  }),
  Rpc.make('MarkThreadRead', {
    payload: { id: ThreadId, sequence: Schema.Natural },
    error: WorkspaceError,
  }),
  Rpc.make('UpdateThreadSettings', {
    payload: UpdateThreadSettings,
    error: Schema.Union([WorkspaceError, ThreadSettingsError]),
  }),
  UploadAttachment,
  Rpc.make('GetThreadAttachment', {
    payload: { id: ThreadId, attachmentId: AttachmentId },
    success: AttachmentContent,
    error: WorkspaceError,
  }),
  Rpc.make('SubmitThreadInput', {
    payload: SubmitThreadInput,
    success: InputId,
    error: WorkspaceError,
  }),
  Rpc.make('CancelThreadRun', {
    payload: { id: ThreadId, runId: RunId },
    error: WorkspaceError,
  }),
  Rpc.make('CancelThreadInput', {
    payload: { id: ThreadId, inputId: SubmitThreadInput.fields.inputId },
    error: WorkspaceError,
  }),
  Rpc.make('GetNewChat', { success: NewChat, error: WorkspaceError }),
  Rpc.make('GetProviderUsage', { success: ProviderUsage, error: WorkspaceError }),
  Rpc.make('MakeDefaultAccount', { payload: AccountTarget, error: WorkspaceError }),
  Rpc.make('SignOutAccount', { payload: AccountTarget, error: WorkspaceError }),
  Rpc.make('GetGitHubStatus', { success: GitHubStatus, error: WorkspaceError }),
  Rpc.make('ListGitHubRepositories', { success: GitHubRepositoryList, error: WorkspaceError }),
  Rpc.make('ListGitHubOrganizations', { success: GitHubOrganizations, error: WorkspaceError }),
  Rpc.make('GetThreadGitHubRemote', {
    payload: { id: ThreadId },
    success: Schema.NullOr(GitHubRemote),
    error: WorkspaceError,
  }),
  Rpc.make('GetGitHubPreview', {
    payload: GitHubTarget,
    success: GitHubPreview,
    error: WorkspaceError,
  }),
  Rpc.make('InspectProjectTarget', {
    payload: { path: FolderPath },
    success: ProjectTarget,
    error: WorkspaceError,
  }),
  Rpc.make('BrowseFolders', {
    payload: { path: Schema.String.check(Schema.isMaxLength(1024)) },
    success: Schema.Array(ProjectFolder),
    error: WorkspaceError,
  }),
  Rpc.make('AddProject', {
    payload: { path: FolderPath },
    success: ProjectChoice,
    error: WorkspaceError,
  }),
  Rpc.make('ListProjects', { success: Schema.Array(ProjectSummary), error: WorkspaceError }),
  Rpc.make('RenameProject', {
    payload: { path: Schema.NonEmptyString, name: ProjectName },
    success: ProjectChoice,
    error: WorkspaceError,
  }),
  Rpc.make('RemoveProject', {
    payload: { path: Schema.NonEmptyString },
    error: WorkspaceError,
  }),
  Rpc.make('GetProjectDefaults', { success: ProjectDefaults, error: WorkspaceError }),
  Rpc.make('GetProjectNamingSettings', {
    payload: { project: FolderPath },
    success: ProjectNamingSettings,
    error: WorkspaceError,
  }),
  Rpc.make('UpdateProjectNamingSetting', {
    payload: { project: FolderPath, change: ProjectNamingChange },
    success: ProjectNamingSettings,
    error: WorkspaceError,
  }),
  Rpc.make('SetProjectNamingSettings', {
    payload: { project: FolderPath, ...ProjectNamingSettings.fields },
    success: ProjectNamingSettings,
    error: WorkspaceError,
  }),
  Rpc.make('SetDefaultFolder', {
    payload: { path: FolderPath },
    success: ProjectDefaults,
    error: WorkspaceError,
  }),
  Rpc.make('GetProjectCheckout', {
    payload: { project: Schema.NonEmptyString },
    success: ProjectCheckout,
    error: WorkspaceError,
  }),
  Rpc.make('SearchFiles', {
    payload: SearchFiles,
    success: Schema.Array(Schema.NonEmptyString),
    error: WorkspaceError,
  }),
  Rpc.make('ListSkills', {
    payload: ListSkills,
    success: Schema.Array(SkillSummary),
    error: WorkspaceError,
  }),
  Rpc.make('CreateThread', {
    payload: CreateThread,
    success: ThreadId,
    error: WorkspaceError,
  }),
  ArchiveThread,
  UnarchiveThread,
  Rpc.make('RenameThread', {
    payload: { id: ThreadId, title: ThreadTitle },
    error: WorkspaceError,
  }),
  Rpc.make('PinThread', {
    payload: { id: ThreadId, pinned: Schema.Boolean },
    error: WorkspaceError,
  }),
  Rpc.make('MarkThreadUnread', {
    payload: { id: ThreadId },
    error: WorkspaceError,
  }),
  Rpc.make('GetThreadLocation', {
    payload: { id: ThreadId },
    success: ThreadLocation,
    error: WorkspaceError,
  }),
  Rpc.make('RevealThreadFolder', {
    payload: { id: ThreadId },
    error: WorkspaceError,
  }),
  Rpc.make('GetThreadDeletion', {
    payload: { id: ThreadId },
    success: ThreadDeletion,
    error: WorkspaceError,
  }),
  Rpc.make('DeleteThread', {
    payload: { id: ThreadId, confirmed: ThreadDeletion },
    success: WorktreeOutcome,
    error: WorkspaceError,
  }),
).middleware(WorkspaceAccess)

export const WorkspaceLiveRpc = RpcGroup.make(
  Rpc.make('WatchWorkspace', { success: Workspace, error: WorkspaceError, stream: true }),
  Rpc.make('WatchThread', {
    payload: { id: ThreadId },
    success: ThreadFrame,
    error: WorkspaceError,
    stream: true,
  }),
  Rpc.make('FollowThread', {
    payload: FollowThread,
    success: ThreadOutput,
    error: WorkspaceError,
    stream: true,
  }),
  Rpc.make('AddAccount', {
    payload: { provider: ProviderName },
    success: AccountSignIn,
    error: WorkspaceError,
    stream: true,
  }),
  Rpc.make('ConnectGitHub', { success: GitHubSignIn, error: WorkspaceError, stream: true }),
  Rpc.make('CloneRepository', {
    payload: CloneRepository,
    success: CloneProgress,
    error: WorkspaceError,
    stream: true,
  }),
  Rpc.make('CreateProject', {
    payload: CreateProject,
    success: ProjectCreation,
    error: WorkspaceError,
    stream: true,
  }),
).middleware(WorkspaceAccess)
