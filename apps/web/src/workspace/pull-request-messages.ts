import { InputId, ThreadId } from '@harness/contracts/ids'
import {
  MergeMethod,
  MergeOutcome,
  MergePullRequest,
  PullRequestBadge,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import { Schema } from 'effect'

const subject = { id: ThreadId, pullRequest: Schema.String }

export const pullRequestMessages = {
  ReceivedPullRequestBadges: { badges: Schema.Array(PullRequestBadge) },
  ReceivedEnvironment: {
    id: ThreadId,
    value: Schema.NullOr(ThreadEnvironment),
    failed: Schema.Boolean,
  },
  StartedEnvironmentWatch: { id: ThreadId },
  RetriedEnvironment: {},
  RequestedAgentAction: {
    id: ThreadId,
    pullRequest: Schema.NullOr(Schema.String),
    action: Schema.Literals([
      'Create',
      'Push',
      'Restack',
      'Conflicts',
      'Checks',
      'Review',
      'Update',
    ]),
    newInputId: InputId,
  },
  RequestedComposerFocus: { id: ThreadId },
  ChangedPullRequestMenu: { ...subject, open: Schema.Boolean },
  CopiedPullRequestLink: { id: ThreadId, url: Schema.String },
  SettledPullRequestCopy: { id: ThreadId, copied: Schema.Boolean },
  RequestedPullRequestRefresh: subject,
  RequestedPullRequestUnlink: subject,
  RequestedPullRequestReady: subject,
  SettledPullRequestRequest: {
    ...subject,
    kind: Schema.Literals(['Ready', 'Unlink', 'Refresh']),
    error: Schema.NullOr(Schema.String),
  },
  OpenedLinkForm: { id: ThreadId },
  EditedPullRequestLink: { id: ThreadId, text: Schema.String },
  SubmittedPullRequestLink: { id: ThreadId },
  CancelledPullRequestLink: { id: ThreadId },
  SettledPullRequestLink: {
    id: ThreadId,
    submission: Schema.Natural,
    error: Schema.NullOr(Schema.String),
  },
  OpenedMergeDialog: { ...subject, method: Schema.optionalKey(MergeMethod) },
  PickedMergeMethod: { method: MergePullRequest.fields.method.schema },
  ReviewedMergeChange: {},
  ConfirmedMerge: {},
  ClosedMergeDialog: {},
  MergedPullRequest: { ...subject, outcome: MergeOutcome },
  FailedMerge: { ...subject, changed: Schema.Boolean, detail: Schema.String },
  FailedMergeReload: { ...subject, reload: Schema.Natural, detail: Schema.String },
}
