import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { listedThread } from './app-queries.ts'
import type { H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { changesSection, locationSection } from './workspace/components/EnvironmentPanel.ts'
import { mergeDialog } from './workspace/components/MergeDialog.ts'
import { pullRequestSection } from './workspace/components/PullRequestSection.ts'
import { isRemote } from './workspace/environments.ts'
import { mergeable } from './workspace/pull-request-action.ts'
import { agentPrompt, repeats } from './workspace/pull-request-prompts.ts'
import {
  currentEnvironment,
  environmentOf,
  linkedByKey,
  panelOf,
  pullRequestKey,
  shownMergePrompt,
} from './workspace/pull-request-state.ts'
import type { PullRequestActions, PullRequestView } from './workspace/pull-request-view.ts'
import { blankDraft, pendingMessage } from './workspace/thread-draft.ts'
import { isArchived } from './workspace/thread-summary.ts'
import { connectedWorkspace, isReconnecting } from './workspace/workspace-connection.ts'

export const pullRequestActions = (
  id: ThreadId,
  project: string,
  preview: boolean,
  remote: boolean,
): PullRequestActions<typeof AppMessage.Type> => ({
  opened: (target) => AppMessage.ShownPullRequest({ id, target }),
  asked: (action, pullRequest) =>
    AppMessage.RequestedAgentAction({
      id,
      pullRequest,
      action,
      newInputId: InputId.make(crypto.randomUUID()),
    }),
  madeReady: (pullRequest) => AppMessage.RequestedPullRequestReady({ id, pullRequest }),
  openedMerge: (pullRequest) => AppMessage.OpenedMergeDialog({ id, pullRequest }),
  archived: AppMessage.RequestedArchive({ id }),
  pickedThread: (thread) => AppMessage.PickedThread({ id: thread }),
  openedBranch:
    !preview &&
    !remote &&
    ((branch, repository) =>
      AppMessage.OpenedBranchChat({ project, branch, ...(repository && { repository }) })),
  changedMenu: (pullRequest, open) => AppMessage.ChangedPullRequestMenu({ id, pullRequest, open }),
  copiedLink: (url) => AppMessage.CopiedPullRequestLink({ id, url }),
  refreshed: (pullRequest) => AppMessage.RequestedPullRequestRefresh({ id, pullRequest }),
  unlinked: (pullRequest) => AppMessage.RequestedPullRequestUnlink({ id, pullRequest }),
  openedLink: AppMessage.OpenedLinkForm({ id }),
  editedLink: (text) => AppMessage.EditedPullRequestLink({ id, text }),
  submittedLink: AppMessage.SubmittedPullRequestLink({ id }),
  cancelledLink: AppMessage.CancelledPullRequestLink({ id }),
  retried: AppMessage.RetriedEnvironment(),
  toggledOthers: AppMessage.ToggledFinished({ list: 'PullRequests' }),
  focusedOther: (row) => AppMessage.FocusedOverviewRow({ row }),
  openedGitHub: !remote && AppMessage.PickedSettingsArea({ area: 'Git & GitHub' }),
})

export const pullRequestView = (
  workspace: WorkspaceResult,
  thread: ThreadDetail,
  state: AppModel,
): PullRequestView => {
  const { id } = thread
  const archive = state.archives[id]
  const draft = state.drafts[id] ?? blankDraft
  const panel = panelOf(state.pullRequests, id, draft)
  const inFlight = pendingMessage(draft, thread)?.text
  const environment = panel.snapshot?.value

  return {
    id,
    ...panel,
    asking: (action, linked) =>
      !!environment && repeats(inFlight, agentPrompt(action, environment, linked)),
    badged: state.pullRequestBadges[id]?.number,
    live: !isRemote(state) && connectedWorkspace(workspace) !== undefined,
    archived: isArchived(listedThread(workspace, id) ?? thread, archive),
    archiving: archive?.sending === true,
    expanded: state.workerPanel.unfolded.includes('PullRequests'),
    focusedRow: state.workerPanel.focusedRow,
  }
}

export const environmentSections = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadDetail,
  state: AppModel,
) => {
  if (thread.coordinator !== undefined || !AsyncResult.isSuccess(workspace)) {
    return undefined
  }

  const { id, project } = thread
  const snapshot = environmentOf(state.pullRequests, id)
  const environment = snapshot?.value ?? null

  const location = locationSection(h, {
    project: thread.projectName,
    branch: thread.branch,
    environment,
  })

  if (snapshot?.status === 'Unsupported') {
    return [location]
  }

  const pullRequests = pullRequestSection(
    h,
    pullRequestView(workspace, thread, state),
    pullRequestActions(id, project, workspace.value.preview, isRemote(state)),
  )

  return [location, changesSection(h, environment), pullRequests]
}

const leftBehind = ({ pullRequests }: AppModel, id: ThreadId | undefined) => {
  const changes = id === undefined ? null : environmentOf(pullRequests, id)?.value?.changes

  return !!changes && (changes.total > 0 || changes.ahead > 0)
}

export const pullRequestMergeDialog = (h: H, state: AppModel, workspace: WorkspaceResult) => {
  const prompt = state.pullRequests.merge

  const linked =
    prompt === null
      ? undefined
      : linkedByKey(state.pullRequests, prompt.id, pullRequestKey(prompt.target))

  return mergeDialog(
    h,
    {
      prompt: shownMergePrompt(state),
      methods: linked?.pullRequest.methods ?? [],
      allowed: linked !== undefined && mergeable(linked),
      current: prompt !== null && currentEnvironment(state.pullRequests, prompt.id) !== null,
      leftBehind: leftBehind(state, prompt?.id),
      offline: isReconnecting(workspace),
    },
    {
      closed: AppMessage.ClosedMergeDialog(),
      confirmed: AppMessage.ConfirmedMerge(),
      reviewed: AppMessage.ReviewedMergeChange(),
      picked: (method) => AppMessage.PickedMergeMethod({ method }),
    },
  )
}
