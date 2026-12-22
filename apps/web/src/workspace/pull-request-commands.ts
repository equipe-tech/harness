import { ThreadId } from '@harness/contracts/ids'
import {
  MergeOutcome,
  MergePullRequest,
  PullRequestError,
  PullRequestTarget,
} from '@harness/contracts/pull-request'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from './services/WorkspaceClient.ts'

const ActionError = Schema.Union([WorkspaceError, PullRequestError])

const actionFailure = (error: { readonly _tag: string }) =>
  error instanceof PullRequestError ? error : workspaceFailure(error)

export class LinkThreadPullRequest extends Command.Service<LinkThreadPullRequest>()(
  'workspace/LinkThreadPullRequest',
  { args: { id: ThreadId, target: PullRequestTarget }, error: ActionError },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => client.LinkPullRequest(request).pipe(Effect.mapError(actionFailure)),
    ),
  )
}

export class UnlinkThreadPullRequest extends Command.Service<UnlinkThreadPullRequest>()(
  'workspace/UnlinkThreadPullRequest',
  { args: { id: ThreadId, target: PullRequestTarget }, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) =>
        client.UnlinkPullRequest(request).pipe(Effect.mapError(workspaceFailure)),
    ),
  )
}

export class RefreshEnvironment extends Command.Service<RefreshEnvironment>()(
  'workspace/RefreshEnvironment',
  { args: { id: ThreadId }, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) =>
        client.RefreshThreadEnvironment(request).pipe(Effect.mapError(workspaceFailure)),
    ),
  )
}

export class ReadyPullRequest extends Command.Service<ReadyPullRequest>()(
  'workspace/ReadyPullRequest',
  {
    args: { id: ThreadId, target: PullRequestTarget, head: Schema.String },
    error: ActionError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) =>
        client.MarkPullRequestReady(request).pipe(Effect.mapError(actionFailure)),
    ),
  )
}

export class SendPullRequestMerge extends Command.Service<SendPullRequestMerge>()(
  'workspace/SendPullRequestMerge',
  { args: MergePullRequest.fields, success: MergeOutcome, error: ActionError },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) =>
        client.MergePullRequest(request).pipe(Effect.mapError(actionFailure)),
    ),
  )
}

export const pullRequestLayers = [
  LinkThreadPullRequest.layer,
  UnlinkThreadPullRequest.layer,
  RefreshEnvironment.layer,
  ReadyPullRequest.layer,
  SendPullRequestMerge.layer,
] as const
