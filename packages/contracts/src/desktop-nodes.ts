import { Schema } from 'effect'
import type { RpcGroup } from 'effect/rpc'

import { GitHubRemote } from './github-links.ts'
import { EnvironmentId } from './ids.ts'
import type { WorkspaceLiveRpc, WorkspaceRpc } from './workspace-rpc.ts'

const nonce = Schema.String.check(Schema.isUUID(4))
const key = { key: nonce }
const attempt = { id: EnvironmentId, attempt: Schema.Natural }
const target = { id: EnvironmentId, generation: nonce, ...key }
const reason = Schema.NonEmptyString.check(Schema.isPattern(/^[A-Za-z]{1,64}$/u))

export const DesktopNodeState = Schema.Struct({
  id: EnvironmentId,
  state: Schema.Literals([
    'Connecting',
    'Online',
    'Reconnecting',
    'Offline',
    'Unavailable',
    'Revalidate',
  ]),
  reason: Schema.optionalKey(reason),
})

export type DesktopNodeState = typeof DesktopNodeState.Type

const commands = Schema.Literals([
  'ArchiveCompletedThread',
  'ArchiveThread',
  'CancelThreadInput',
  'CancelThreadRun',
  'ChangeThreadLifecycle',
  'ContinueWithModel',
  'CreateThread',
  'CreateThreadInGroup',
  'EditThreadGroup',
  'GetCheckout',
  'GetCheckoutFiles',
  'GetGitHubItems',
  'GetGitHubPreview',
  'GetGitHubStatus',
  'GetGitHubUsage',
  'GetMemory',
  'GetMemoryEvidence',
  'GetMessageFile',
  'GetNamingSettings',
  'GetNewChat',
  'GetProjectCheckout',
  'GetProjectDefaults',
  'GetProviderUsage',
  'GetPullRequestDetail',
  'GetPullRequestFiles',
  'GetRemoteThreadStart',
  'GetStorage',
  'GetThread',
  'GetThreadAlertPreviews',
  'GetThreadAttachment',
  'GetThreadGitHubRemote',
  'GetThreadLocation',
  'GetThreadOptions',
  'GetThreadRules',
  'GetThreadSession',
  'GetUsageReport',
  'GetWorkerLimit',
  'ListGitHubRepositories',
  'ListProjects',
  'ListSkills',
  'MarkThreadRead',
  'MarkThreadUnread',
  'PinThread',
  'PlaceThreads',
  'PostToRoom',
  'ReadRoomPosts',
  'RenameThread',
  'SearchFiles',
  'SetQuotaResume',
  'SubmitThreadInput',
  'UnarchiveThread',
  'UpdateThreadSettings',
  'UploadAttachment',
] as const satisfies ReadonlyArray<RpcGroup.Rpcs<typeof WorkspaceRpc>['_tag']>)

const watches = Schema.Literals([
  'WatchWorkspace',
  'WatchThread',
  'WatchRoom',
  'WatchTerminals',
  'WatchTerminal',
  'WatchThreadEnvironment',
  'WatchFollowedPullRequests',
  'WatchPullRequestStatuses',
  'WatchBackgroundCommands',
  'WatchBackgroundLog',
] as const satisfies ReadonlyArray<RpcGroup.Rpcs<typeof WorkspaceLiveRpc>['_tag']>)

const request = {
  _tag: Schema.Literal('Request'),
  id: Schema.Natural,
  payload: Schema.Unknown,
}

export const DesktopCommand = Schema.Struct({ ...request, tag: commands })

export const DesktopWatch = Schema.Struct({
  ...request,
  tag: watches,
  resume: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
})

export const DesktopNodeRequest = Schema.TaggedUnion({
  List: key,
  Connect: attempt,
  Disconnect: attempt,
  Wake: { verify: Schema.Boolean },
  Prepare: { ...target, ...GitHubRemote.fields },
  Command: { ...target, rpc: DesktopCommand },
  Watch: { ...target, rpc: DesktopWatch },
  Ack: target,
  Cancel: target,
})

export type DesktopNodeRequest = typeof DesktopNodeRequest.Type

export const DesktopNodeEvent = Schema.TaggedUnion({
  Listed: { ...key, ids: Schema.Array(EnvironmentId) },
  ListFailed: key,
  State: { ...DesktopNodeState.fields, ...attempt, generation: nonce },
  Prepared: { ...target, project: Schema.NonEmptyString },
  Reply: { ...target, body: Schema.String },
  Frame: { ...target, value: Schema.Unknown },
  End: target,
  Failed: { ...target, reason },
})

export type DesktopNodeEvent = typeof DesktopNodeEvent.Type

export type DesktopNodeBridge = {
  readonly revoke?: () => void
  readonly send: (request: DesktopNodeRequest) => void
  readonly subscribe: (listen: (event: DesktopNodeEvent) => void) => () => void
}
