import { InputId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEnvironment } from '@harness/contracts/pull-request'
import { pullRequestStatus } from '@harness/contracts/pull-request-status'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { Scope } from 'effect'
import type { HttpClient } from 'effect/http'
import { AsyncResult } from 'effect/reactivity'

import { buttonClass } from '#components/Button'

import { pullRequestActions, pullRequestView } from './app-environment.ts'
import { failedQuery, pageView } from './app-pull-request-page-view.ts'
import type { PageQueries, PageScope } from './app-pull-request-page-view.ts'
import { selectionMatches } from './app-pull-request-queries.ts'
import type { H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { diffView } from './workspace/components/DiffView.ts'
import type { DiffActions } from './workspace/components/DiffView.ts'
import { verdictControls } from './workspace/components/PullRequestControls.ts'
import { pullRequestList } from './workspace/components/PullRequestList.ts'
import { autoMergeSwitch } from './workspace/components/PullRequestMerge.ts'
import { missingPullRequest, pullRequestPage } from './workspace/components/PullRequestPage.ts'
import { loadFailure } from './workspace/components/PullRequestSection.ts'
import { stackPopover } from './workspace/components/PullRequestStackPopover.ts'
import type { PullRequestTabs } from './workspace/components/PullRequestTabs.ts'
import { counted } from './workspace/count-label.ts'
import { openConversationCounts } from './workspace/diff-files.ts'
import { stateMark } from './workspace/pull-request-label.ts'
import { listsPullRequests, pullRequestCount } from './workspace/pull-request-list.ts'
import type { PageActions, PageView } from './workspace/pull-request-page-view.ts'
import { lineSlot, viewedSlot } from './workspace/pull-request-page.ts'
import type { ShownPullRequest } from './workspace/pull-request-page.ts'
import {
  environmentOf,
  pullRequestKey,
  pullRequestNotice,
  shownPullRequest,
} from './workspace/pull-request-state.ts'
import { shownRun } from './workspace/run-changes.ts'
import { blankDraft } from './workspace/thread-draft.ts'

const newInputId = () => InputId.make(crypto.randomUUID())

const pageActions = (
  id: ThreadId,
  project: string,
  preview: boolean,
): PageActions<typeof AppMessage.Type> => ({
  base: pullRequestActions(id, project, preview),
  popover: (popover) => AppMessage.ChangedPagePopover({ popover }),
  mergedWith: (pullRequest, method) => AppMessage.OpenedMergeDialog({ id, pullRequest, method }),
  changed: (target, slot, change) =>
    AppMessage.RequestedPullRequestChange({ id, target, slot, change }),
  toggled: (entries, open) => AppMessage.ToggledActivityEntry({ entries, open }),
  replied: (conversation) => AppMessage.OpenedReply({ conversation }),
  edited: (slot, text) => AppMessage.EditedPageText({ slot, text }),
  helped: (conversation) =>
    AppMessage.RequestedConversationHelp({ id, conversation, newInputId: newInputId() }),
  fixed: (pullRequest, check) =>
    AppMessage.RequestedCheckFix({ id, pullRequest, check, newInputId: newInputId() }),
  toggledChecks: (open) => AppMessage.ToggledPageChecks({ open }),
  filtered: (filter) => AppMessage.PickedActivityFilter({ filter }),
  toggledOlder: (open) => AppMessage.ToggledOlderActivity({ open }),
  focused: (entry) => AppMessage.FocusedActivityEntry({ entry }),
  openedList: AppMessage.ReturnedToPullRequests(),
  openedChanges: AppMessage.OpenedPullRequestView({ view: 'Changes' }),
  openedDiff: (path) => AppMessage.OpenedConversationDiff({ path }),
  refreshed: AppMessage.RefreshedPullRequestPage({ id }),
})

const diffActions: DiffActions<typeof AppMessage.Type> = {
  picked: (path) => AppMessage.PickedDiffFile({ path }),
  selected: (id, line) => AppMessage.SelectedDiffLine({ id, ...line }),
  cleared: AppMessage.ClearedDiffSelection(),
  edited: (slot, text) => AppMessage.EditedPageText({ slot, text }),
  submitted: (id) => AppMessage.SubmittedLineComment({ id, newInputId: newInputId() }),
  toggledPost: AppMessage.ToggledGitHubPost(),
  showedMore: (path) => AppMessage.ShownMoreLines({ path }),
  folded: (paths, open) => AppMessage.FoldedDiffFiles({ paths, open }),
  toggledFolder: (path, open) => AppMessage.ToggledDiffFolder({ path, open }),
  toggledTree: (open) => AppMessage.ToggledDiffTree({ open }),
  pickedLayout: (split) => AppMessage.ChangedDiffLayout({ split }),
}

const warning = (h: H, text: string) =>
  h.p.class('environment-alert page-missing').attr('role', 'alert').children(text)

const progress = (h: H, text: string) => h.p.class('environment-note page-missing').children(text)

const dockStatus = (h: H, { thread: { id }, state }: PageScope) => {
  const notice = pullRequestNotice(state.pullRequests, id, state.drafts[id] ?? blankDraft)

  return h.div
    .key('notice')
    .attr('role', 'status')
    .children(notice && h.p.class('environment-note page-footer').children(notice))
}

const reviewedDiff = (id: ThreadId, { key, target, linked }: PageView) => ({
  key,
  url: linked.pullRequest.url,
  viewed: (path: string, viewed: boolean) =>
    AppMessage.RequestedPullRequestChange({
      id,
      target,
      slot: viewedSlot(key, path),
      change: { _tag: 'View', path, viewed },
    }),
})

const diffSubject = (id: ThreadId, view: PageView | undefined, runId?: RunId) =>
  view === undefined
    ? { slot: lineSlot(id, runId), agent: true, github: null }
    : {
        slot: lineSlot(id, view.key),
        agent: view.linked.current,
        github: reviewedDiff(id, view),
      }

const shownFiles = ({ queries }: PageScope, shown: boolean, runId: RunId | undefined) => {
  if (runId !== undefined) {
    return queries.runFiles
  }

  return shown ? queries.diffFiles : queries.checkoutFiles
}

const diffBody = (
  h: H,
  scope: PageScope,
  view: PageView | undefined,
  shown: boolean,
  runId?: RunId,
) => {
  const { thread, workspace, state, queries, wide } = scope
  const files = shownFiles(scope, shown, runId)
  const { id } = thread

  if (failedQuery(files)) {
    return warning(h, 'Could not load the changes.')
  }

  if (!AsyncResult.isSuccess(files) || (shown && view === undefined)) {
    return progress(h, 'Loading changes…')
  }

  return diffView(
    h,
    {
      id,
      files: files.value,
      refreshing: files.waiting,
      staleSelection: !selectionMatches(state, id, queries, shown || runId !== undefined),
      page: state.pullRequests.page,
      wide,
      split: wide && state.workerPanel.splitDiff,
      conversations: openConversationCounts(view?.detail?.activity ?? []),
      live: pullRequestView(workspace, thread, state).live,
      ...diffSubject(id, view, runId),
    },
    diffActions,
  )
}

const runBody = (h: H, scope: PageScope, { runId }: NonNullable<ReturnType<typeof shownRun>>) =>
  h.div
    .key(`run-${runId}`)
    .class('run-changes-page')
    .children(
      h.div.class('run-changes-scope').children(
        h.span.class('truncate').children('Changes of one run'),
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attrs({ type: 'button' })
          .on('click', AppMessage.OpenedPullRequestView({ view: 'Changes' }))
          .children('All changes'),
      ),
      diffBody(h, scope, undefined, false, runId),
    )

const changesBody = (h: H, scope: PageScope, view: PageView | undefined, shown: boolean) => {
  const run = shownRun(scope.state.pullRequests.page, scope.thread.id)

  return run ? runBody(h, scope, run) : diffBody(h, scope, view, shown)
}

const createRequest = ({ id, live, archived, snapshot }: ReturnType<typeof pullRequestView>) =>
  live && !archived && snapshot?.current === true
    ? AppMessage.RequestedAgentAction({
        id,
        pullRequest: null,
        action: 'Create',
        newInputId: newInputId(),
      })
    : undefined

const missingNote = ({ changes }: ThreadEnvironment) =>
  changes === null || changes.total === 0
    ? ''
    : `${counted(changes.total, 'file')} with uncommitted changes`

const missingBody = (
  h: H,
  { thread, workspace, state }: PageScope,
  { base }: PageActions<typeof AppMessage.Type>,
) => {
  const view = pullRequestView(workspace, thread, state)
  const environment = view.snapshot?.value ?? null

  if (view.snapshot?.status === 'Failed' && environment === null) {
    return h.div.class('page-missing').children(loadFailure(h, view, base))
  }

  if (environment?.checked !== true) {
    return progress(h, 'Checking pull requests…')
  }

  const { branch } = environment

  return missingPullRequest(h, {
    title: branch === null ? 'No pull request yet' : `No pull request for ${branch}`,
    note: missingNote(environment),
    asking: view.asking('Create', undefined),
    asked: createRequest(view),
  })
}

const pullRequestBody = (
  h: H,
  scope: PageScope,
  view: PageView | undefined,
  shown: boolean,
  actions: PageActions<typeof AppMessage.Type>,
) => {
  if (view !== undefined) {
    return pullRequestPage(h, view, actions)
  }

  if (!shown) {
    return missingBody(h, scope, actions)
  }

  return failedQuery(scope.queries.detail)
    ? warning(h, 'Could not load the pull request.')
    : progress(h, 'Loading the pull request…')
}

const listBody = (
  h: H,
  scope: PageScope,
  shown: ShownPullRequest | undefined,
  actions: PageActions<typeof AppMessage.Type>,
) => {
  const { workspace, thread, state } = scope
  const environment = environmentOf(state.pullRequests, thread.id)?.value

  return environment
    ? pullRequestList(
        h,
        pullRequestView(workspace, thread, state),
        environment,
        shown && pullRequestKey(shown.target),
        actions.base,
      )
    : missingBody(h, scope, actions)
}

const shownSummary = (view: PageView | undefined, state: AppModel, id: ThreadId) => {
  const pullRequest = view?.linked.pullRequest

  return pullRequest === undefined
    ? state.pullRequestBadges[id]
    : { ...pullRequest, status: pullRequestStatus(pullRequest) }
}

const tabFacts = (
  view: PageView | undefined,
  shown: ShownPullRequest | undefined,
  { state, thread: { id } }: PageScope,
) => {
  const count = pullRequestCount(state, id)

  if (shown !== undefined && view === undefined) {
    return { count, number: shown.target.number, mark: undefined, changes: null }
  }

  const pullRequest = view?.linked.pullRequest

  const summary = shownSummary(view, state, id)

  return {
    count,
    number: summary?.number,
    mark: summary && stateMark(summary.state, summary.status),
    changes: pullRequest ?? environmentOf(state.pullRequests, id)?.value?.changes ?? null,
  }
}

const barOf = (
  h: H,
  view: PageView,
  changes: boolean,
  actions: PageActions<typeof AppMessage.Type>,
) => ({
  url: changes ? view.linked.pullRequest.url : undefined,
  stack: stackPopover(h, view, actions),
  refresh: view.live ? actions.refreshed : undefined,
  controls:
    view.wide &&
    changes &&
    h.div
      .key('controls')
      .class('page-bar')
      .children(autoMergeSwitch(h, view, actions), verdictControls(h, view, actions)),
})

export const pullRequestTabs = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadDetail,
  state: AppModel,
  queries: PageQueries,
): PullRequestTabs<typeof AppMessage.Type, HttpClient.HttpClient | Scope.Scope> | undefined => {
  const { id, project, coordinator } = thread
  const supported = environmentOf(state.pullRequests, id)?.status !== 'Unsupported'

  if (coordinator !== undefined || !AsyncResult.isSuccess(workspace) || !supported) {
    return undefined
  }

  const wide = state.workerPanel.maximized && !state.overlaidPanel
  const scope: PageScope = { workspace, thread, state, queries, wide }
  const shown = shownPullRequest(state.pullRequests, id, state.pullRequestBadges[id]?.number)
  const view = shown && pageView(scope, shown)
  const actions = pageActions(id, project, workspace.value.preview)
  const changes = state.workerPanel.view === 'Changes'
  const listing = listsPullRequests(state, id)

  const pullsBody = () =>
    listing
      ? listBody(h, scope, shown, actions)
      : pullRequestBody(h, scope, view, shown !== undefined, actions)

  return {
    ...tabFacts(view, shown, scope),
    opened: (next) => AppMessage.OpenedPullRequestView({ view: next }),
    bar: view && !listing ? barOf(h, view, changes, actions) : undefined,
    body: () => [
      changes ? changesBody(h, scope, view, shown !== undefined) : pullsBody(),
      (changes || (!listing && !view)) && dockStatus(h, scope),
    ],
  }
}
