import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { PullRequestTarget } from '@harness/contracts/pull-request'
import { PullRequestChange } from '@harness/contracts/pull-request-detail'
import { Schema } from 'effect'

import { ActivityFilter, LineRange, PagePopoverChoice } from './pull-request-page.ts'
import { PullRequestView } from './worker-panel.ts'

const LinePost = Schema.Struct({
  range: LineRange,
  body: Schema.String,
  target: PullRequestTarget,
  deliver: Schema.Boolean,
  newInputId: InputId,
})

export const pullRequestPageMessages = {
  OpenedPullRequestView: { view: PullRequestView },
  OpenedRunChanges: { id: ThreadId, runId: RunId },
  ReturnedToPullRequests: {},
  MissedListedRow: {},
  ShownPullRequest: { id: ThreadId, target: PullRequestTarget },
  ChangedPagePopover: { popover: PagePopoverChoice },
  ToggledPageChecks: { open: Schema.Boolean },
  PickedActivityFilter: { filter: ActivityFilter },
  ToggledOlderActivity: { open: Schema.Boolean },
  FocusedActivityEntry: { entry: Schema.NullOr(Schema.String) },
  RequestedCheckFix: {
    id: ThreadId,
    pullRequest: Schema.String,
    check: Schema.String,
    newInputId: InputId,
  },
  PickedDiffFile: { path: Schema.String },
  OpenedConversationDiff: { path: Schema.String },
  ShownMoreLines: { path: Schema.String },
  FoldedDiffFiles: { paths: Schema.Array(Schema.String), open: Schema.Boolean },
  ToggledDiffFolder: { path: Schema.String, open: Schema.Boolean },
  ToggledDiffTree: { open: Schema.Boolean },
  ChangedDiffLayout: { split: Schema.Boolean },
  SelectedDiffLine: {
    id: ThreadId,
    path: Schema.NonEmptyString,
    side: LineRange.fields.side,
    line: Schema.Int,
    extend: Schema.Boolean,
  },
  ClearedDiffSelection: {},
  ToggledGitHubPost: {},
  ToggledActivityEntry: { entries: Schema.Array(Schema.String), open: Schema.Boolean },
  OpenedReply: { conversation: Schema.NullOr(Schema.String) },
  EditedPageText: { slot: Schema.String, text: Schema.String },
  RequestedPullRequestChange: {
    id: ThreadId,
    target: PullRequestTarget,
    slot: Schema.String,
    change: PullRequestChange,
  },
  SettledPullRequestChange: {
    slot: Schema.String,
    sequence: Schema.Natural,
    change: PullRequestChange,
    error: Schema.NullOr(Schema.String),
  },
  RefreshedPullRequestPage: { id: ThreadId },
  RequestedConversationHelp: { id: ThreadId, conversation: Schema.String, newInputId: InputId },
  SubmittedLineComment: { id: ThreadId, newInputId: InputId },
  SettledLinePost: {
    id: ThreadId,
    sequence: Schema.Natural,
    post: LinePost,
    error: Schema.NullOr(Schema.String),
  },
}
