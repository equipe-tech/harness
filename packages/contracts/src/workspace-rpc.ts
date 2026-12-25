import { Schema, Struct } from 'effect'
import { Rpc, RpcGroup, RpcMiddleware } from 'effect/rpc'

import {
  DeleteBackgroundCommand,
  WatchBackgroundCommands,
  WatchBackgroundLog,
} from './background-command.ts'
import { checkoutRpcs } from './checkout-rpc.ts'
import { CoordinationSettings, GroupThreads, SetCoordination } from './coordination.ts'
import { GitHubSignIn, GitHubStatus } from './github-connection.ts'
import {
  GitHubItemStatus,
  GitHubItemTargets,
  GitHubPreview,
  GitHubRemote,
  GitHubTarget,
} from './github-links.ts'
import {
  CloneProgress,
  CloneRepository,
  GitHubProjectOrigin,
  GitHubRepositoryList,
  GitHubRepositoryQuery,
} from './github-repositories.ts'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from './ids.ts'
import {
  AttachmentContent,
  AttachmentId,
  AttachmentUpload,
  InputAttachment,
} from './input-attachment.ts'
import { memoryRpcs } from './memory-rpc.ts'
import { ListSkills, SearchFiles, SkillSummary } from './mention-sources.ts'
import { MessageFile } from './message-file.ts'
import { CreateProject, GitHubOrganizations, ProjectCreation } from './project-creation.ts'
import { ProjectChoice } from './project-folders.ts'
import { projectRpcs } from './project-rpc.ts'
import {
  AccountChoice,
  AccountSignIn,
  AccountTarget,
  ProviderName,
  ProviderUsage,
} from './provider-account.ts'
import { Quota } from './provider-quota.ts'
import { pullRequestDetailRpcs } from './pull-request-detail.ts'
import { pullRequestLiveRpcs, pullRequestRpcs } from './pull-request.ts'
import { Questions } from './question.ts'
import { ContinueWithModel, QuotaPause, SetQuotaResume } from './quota-resume.ts'
import { ServerStatus } from './server-status.ts'
import { WorkspaceRecovery } from './server-trace.ts'
import { GetThreadAlertPreviews } from './thread-alert-preview.ts'
import { ArchiveCompletedThread, ArchiveThread, UnarchiveThread } from './thread-archive.ts'
import { ThreadDeletion, WorktreeOutcome } from './thread-deletion.ts'
import { RecordedAt, ThreadEvent, ThreadSequence } from './thread-event.ts'
import { CreateThread, CreateThreadInGroup, SubmitThreadInput } from './thread-input.ts'
import { lifecycleRpcs } from './thread-lifecycle.ts'
import { RunUsage, ThreadMeters } from './thread-meters.ts'
import { ThreadLocation, ThreadTitle } from './thread-organization.ts'
import { ThreadSettingsError, UpdateThreadSettings } from './thread-settings.ts'
import { TimelineEntry, ToolKind } from './thread-timeline.ts'
import { TimelinePatch } from './timeline-patch.ts'
import { WorkerProfile } from './worker-profile.ts'
import { WorkspaceError } from './workspace-error.ts'
import { ThreadFailure, ThreadSummary, WireWorkspace } from './workspace-sync.ts'

const PendingQuestion = Schema.Struct({
  runId: RunId,
  toolCallId: ToolCallId,
  questions: Questions,
})

export type PendingQuestion = typeof PendingQuestion.Type

export {
  ThreadAlertPreview,
  ThreadAlertPreviewKey,
  ThreadAlertPreviewKeys,
} from './thread-alert-preview.ts'

export { ThreadSummary, Workspace } from './workspace-sync.ts'

export type { TimelineEntry, WorkStep } from './thread-timeline.ts'

export const ThreadDetail = Schema.Struct({
  ...ThreadSummary.fields,
  startup: Schema.optionalKey(
    Schema.Struct({
      request: CreateThread,
      revision: Schema.Natural,
      failure: Schema.optionalKey(WorkspaceError.fields.reason),
    }),
  ),
  timeline: Schema.Array(TimelineEntry),
  workers: Schema.optionalKey(Schema.Array(ThreadId)),
  workerProfiles: Schema.optionalKey(Schema.Array(WorkerProfile)),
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
  sequence: Schema.Natural,
  runId: Schema.optionalKey(RunId),
  runStartedAt: RecordedAt,
  runUsage: Schema.optionalKey(RunUsage),
  stopSequence: Schema.optionalKey(ThreadSequence),
  quotaResume: Schema.optionalKey(QuotaPause),
  failure: Schema.optionalKey(ThreadFailure),
  pendingQuestion: Schema.optionalKey(PendingQuestion),
  meters: Schema.optionalKey(ThreadMeters),
})

export type ThreadDetail = typeof ThreadDetail.Type

const ThreadSessionState = ThreadDetail.mapFields(
  Struct.pick([
    'id',
    'cwd',
    'coordinator',
    'model',
    'thinking',
    'speed',
    'imageInput',
    'sequence',
    'runId',
    'pendingQuestion',
  ]),
)

export type ThreadSessionState = typeof ThreadSessionState.Type

export { ContinueWithModel, matchingQuota, ResumeSchedule, SetQuotaResume } from './quota-resume.ts'

export const threadMetadataHeader = 'x-harness-thread-metadata'

export const threadFailureReadHeader = 'x-harness-thread-failure-read'

export const threadPatchHeader = 'x-harness-thread-patch'

export const threadRequestsHeader = 'x-harness-thread-requests'

export const threadPartsHeader = 'x-harness-thread-parts'

export const ThreadFrame = Schema.TaggedUnion({
  Detail: { thread: ThreadDetail },
  Patch: {
    from: Schema.Natural,
    thread: ThreadDetail.mapFields(Struct.omit(['timeline', 'workerProfiles'])),
    timeline: TimelinePatch,
    workerProfiles: ThreadDetail.fields.workerProfiles,
  },
  Metadata: { id: ThreadId, sequence: ThreadSequence, status: Schema.Literals(['Done', 'Idle']) },
  FailureRead: { id: ThreadId, sequence: ThreadSequence, unseenFailure: Schema.Boolean },
  Streaming: { from: Schema.Natural, text: Schema.String },
})

export type ThreadFrame = typeof ThreadFrame.Type

export const ThreadPart = Schema.TaggedUnion({
  Latest: { thread: ThreadDetail },
  Part: { text: Schema.String, last: Schema.Boolean },
})

export type ThreadPart = typeof ThreadPart.Type

export const workspaceSyncHeader = 'x-harness-workspace-sync'

export { WorkspaceError } from './workspace-error.ts'

export { ArchiveReceipt } from './thread-archive.ts'

export { ThreadDeletion, WorktreeLoss, WorktreeOutcome } from './thread-deletion.ts'

export {
  CreateThread,
  hasInputContent,
  SubmitThreadInput,
  threadInputLength,
} from './thread-input.ts'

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
  anonymousClaudeWindows: Schema.optionalKey(Schema.Array(Quota)),
  host: Schema.NonEmptyString,
  projects: Schema.Array(ProjectChoice),
  models: Schema.Array(ModelChoice),
  accounts: Schema.Array(
    Schema.Struct({ ...AccountChoice.fields, windows: Schema.optionalKey(Schema.Array(Quota)) }),
  ),
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  speed: Schema.NonEmptyString,
})

export type NewChat = typeof NewChat.Type

const ThreadOptions = Schema.Struct({
  ...Struct.pick(NewChat.fields, ['models', 'model', 'thinking', 'speed']),
  accounts: Schema.Array(AccountChoice),
})

export type ThreadOptions = typeof ThreadOptions.Type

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
export const workspaceScopeHeader = 'x-harness-workspace-scope'
export const workspacePingTimeout = '15 seconds'

export class WorkspaceAccess extends RpcMiddleware.Service<WorkspaceAccess>()('WorkspaceAccess', {
  error: WorkspaceError,
}) {}

const UploadAttachment = Rpc.make('UploadAttachment', {
  payload: AttachmentUpload,
  success: InputAttachment,
  error: WorkspaceError,
})

export const WorkspaceUploadRpc = RpcGroup.make(UploadAttachment).middleware(WorkspaceAccess)

const GitHubLogin = Schema.Struct({ login: Schema.NonEmptyString })

const GitHubRepositoryRequest = Schema.UndefinedOr(
  Schema.Union([
    GitHubRepositoryQuery,
    Schema.Struct({
      ...GitHubLogin.fields,
      page: Schema.optionalKey(Schema.Never),
      search: Schema.optionalKey(Schema.Never),
      owner: Schema.optionalKey(Schema.Never),
    }),
  ]),
)

export const WorkspaceRpc = RpcGroup.make(
  ...checkoutRpcs,
  ...lifecycleRpcs,
  ...memoryRpcs,
  Rpc.make('GetCoordination', {
    payload: { project: CoordinationSettings.fields.project },
    success: CoordinationSettings,
    error: WorkspaceError,
  }),
  Rpc.make('SetCoordination', {
    payload: SetCoordination,
    success: CoordinationSettings,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
  Rpc.make('GroupThreads', {
    payload: GroupThreads,
    success: CoordinationSettings,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
  DeleteBackgroundCommand,
  GetThreadAlertPreviews,
  Rpc.make('ReportWorkspaceRecovery', {
    payload: WorkspaceRecovery,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
  Rpc.make('GetThread', {
    payload: { id: ThreadId },
    success: ThreadDetail,
    error: WorkspaceError,
  }),
  Rpc.make('GetThreadSession', {
    payload: { id: ThreadId },
    success: ThreadSessionState,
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
  Rpc.make('GetMessageFile', {
    payload: { id: ThreadId, path: Schema.String },
    success: MessageFile,
    error: WorkspaceError,
  }),
  Rpc.make('RevealMessageFile', {
    payload: { id: ThreadId, path: Schema.String },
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
  Rpc.make('SetQuotaResume', { payload: SetQuotaResume, error: WorkspaceError }),
  Rpc.make('ContinueWithModel', { payload: ContinueWithModel, error: WorkspaceError }),
  Rpc.make('CancelThreadInput', {
    payload: { id: ThreadId, inputId: SubmitThreadInput.fields.inputId },
    error: WorkspaceError,
  }),
  Rpc.make('GetNewChat', { success: NewChat, error: WorkspaceError }),
  Rpc.make('GetThreadOptions', {
    payload: { includeAccounts: Schema.Boolean, cwd: Schema.optionalKey(Schema.NonEmptyString) },
    success: ThreadOptions,
    error: WorkspaceError,
  }),
  Rpc.make('GetProviderUsage', {
    payload: Schema.UndefinedOr(Schema.Struct({ force: Schema.Boolean })),
    success: ProviderUsage,
    error: WorkspaceError,
  }),
  Rpc.make('MakeDefaultAccount', { payload: AccountTarget, error: WorkspaceError }),
  Rpc.make('SignOutAccount', { payload: AccountTarget, error: WorkspaceError }),
  Rpc.make('GetServerStatus', { success: ServerStatus, error: WorkspaceError }),
  Rpc.make('GetGitHubStatus', { success: GitHubStatus, error: WorkspaceError }),
  Rpc.make('ListGitHubRepositories', {
    payload: GitHubRepositoryRequest,
    success: GitHubRepositoryList,
    error: WorkspaceError,
  }),
  Rpc.make('CheckGitHubProjectOrigin', {
    payload: GitHubProjectOrigin,
    success: Schema.Boolean,
    error: WorkspaceError,
  }),
  Rpc.make('ListGitHubOrganizations', {
    payload: Schema.UndefinedOr(GitHubLogin),
    success: GitHubOrganizations,
    error: WorkspaceError,
  }),
  Rpc.make('GetThreadGitHubRemote', {
    payload: { id: ThreadId },
    success: Schema.NullOr(GitHubRemote),
    error: WorkspaceError,
  }),
  Rpc.make('GetGitHubItems', {
    payload: { items: GitHubItemTargets },
    success: Schema.Array(Schema.NullOr(GitHubItemStatus)),
    error: WorkspaceError,
  }),
  Rpc.make('GetGitHubPreview', {
    payload: GitHubTarget,
    success: GitHubPreview,
    error: WorkspaceError,
  }),
  ...projectRpcs,
  ...pullRequestRpcs,
  ...pullRequestDetailRpcs,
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
  Rpc.make('CreateThreadInGroup', {
    payload: CreateThreadInGroup,
    success: ThreadId,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
  ArchiveThread,
  ArchiveCompletedThread,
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
  ...pullRequestLiveRpcs,
  WatchBackgroundCommands,
  WatchBackgroundLog,
  Rpc.make('WatchWorkspace', { success: WireWorkspace, error: WorkspaceError, stream: true }),
  Rpc.make('WatchThread', {
    payload: { id: ThreadId },
    success: Schema.Union([ThreadFrame, ThreadPart]),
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
