import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { PullRequestTarget } from '@harness/contracts/pull-request'
import type { PullRequestChange, PullRequestDetail } from '@harness/contracts/pull-request-detail'
import { Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { delivered, preparedDelivery } from './app-pull-request-agent.ts'
import { writable } from './app-pull-request-link.ts'
import { localPatch, selectionMatches } from './app-pull-request-queries.ts'
import { selectedId } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import { rowLimit } from './workspace/diff-lines.ts'
import { SendPullRequestChange, RefreshEnvironment } from './workspace/pull-request-commands.ts'
import { requestFailure } from './workspace/pull-request-failure.ts'
import { LineField, ListedRow, PullsTab, ReplyField } from './workspace/pull-request-page-fields.ts'
import {
  actionSlot,
  changeOf,
  clearedDiffSelection,
  failedLine,
  lineSlot,
  markedViewed,
  openedPage,
  openedReply,
  revealedFile,
  rowsOf,
  selectedLines,
  sendingChange,
  settledChange,
  settledViewed,
  startedChange,
  toggledEntry,
  toggledPost,
  withoutLineFailure,
  withoutText,
} from './workspace/pull-request-page.ts'
import type { PullRequestPage } from './workspace/pull-request-page.ts'
import { conversationPrompt, linePrompt } from './workspace/pull-request-prompts.ts'
import type { LineTarget } from './workspace/pull-request-prompts.ts'
import { pullRequestKey, shownPullRequest } from './workspace/pull-request-state.ts'
import { shownRun } from './workspace/run-changes.ts'
import { savedDiffLayout } from './workspace/shell-layout.ts'
import { openedPullRequestView } from './workspace/worker-panel.ts'

const openedView = AppDef.update('OpenedPullRequestView', ($, { view }) =>
  $.combine(
    ($) => $.evolve({ workerPanel: (panel) => openedPullRequestView(panel, view) }),
    ($) => ($.model.pullRequests.page.run === null ? $.model : paged($, withoutRun)),
  ),
)

const withoutRun = (page: PullRequestPage) => openedPage(page, page.shown)

const openedRun = AppDef.update('OpenedRunChanges', ($, { id, runId }) => {
  const owner = selectedId($.queries.workspace, $.model, $.props.selected)

  return owner === undefined
    ? $.model
    : $.combine(
        ($) => $.evolve({ workerPanel: (panel) => openedPullRequestView(panel, 'Changes') }),
        ($) => paged($, (page) => ({ ...withoutRun(page), run: { owner, id, runId } })),
      )
})

const paged = ($: AppUpdate, change: (page: PullRequestPage) => PullRequestPage) =>
  $.evolve({
    pullRequests: () => ({ ...$.model.pullRequests, page: change($.model.pullRequests.page) }),
  })

const refreshed = AppDef.update('RefreshedPullRequestPage', ($, { id }) =>
  writable($, id)
    ? paged($, (page) => ({ ...page, revision: page.revision + 1 })).run(
        RefreshEnvironment.make({ id }).pipe(
          Command.match({ onSuccess: () => Component.noop, onFailure: () => Component.noop }),
        ),
      )
    : $.model,
)

const shownOf = ($: AppUpdate, id: ThreadId) =>
  shownPullRequest($.model.pullRequests, id, $.model.pullRequestBadges[id]?.number)

const sentText = (change: PullRequestChange) =>
  change._tag === 'Comment' || change._tag === 'Reply' ? change.body : undefined

const optimistic = (page: PullRequestPage, slot: string, change: PullRequestChange) =>
  change._tag === 'View'
    ? markedViewed(
        change.viewed ? revealedFile(page, change.path, 'nearest') : page,
        slot,
        change.path,
        change.viewed,
      )
    : page

const requested = AppDef.update('RequestedPullRequestChange', ($, { id, target, slot, change }) => {
  const { page } = $.model.pullRequests

  if (!writable($, id) || sendingChange(page, slot)) {
    return $.model
  }

  const settle = (error: string | null) =>
    AppMessage.SettledPullRequestChange({ slot, sequence: page.sequence, change, error })

  return paged($, (current) => optimistic(startedChange(current, slot), slot, change)).run(
    SendPullRequestChange.make({ id, target, change }).pipe(
      Command.match({
        onSuccess: () => settle(null),
        onFailure: (error) => settle(requestFailure(error)),
      }),
    ),
  )
})

const accepted = (page: PullRequestPage, slot: string, change: PullRequestChange) => {
  const text = sentText(change)
  const next = text === undefined ? page : withoutText(page, slot, text)

  if (change._tag === 'View') {
    return settledViewed(next, slot, change.path, false, change.viewed)
  }

  return {
    ...next,
    revision: page.revision + 1,
    reply:
      change._tag === 'Reply' &&
      page.reply === change.conversation &&
      next.texts[slot] === undefined
        ? null
        : page.reply,
  }
}

const confirmedAutoMerge = ($: AppUpdate, slot: string, change: PullRequestChange) => {
  const detail = Option.getOrUndefined(AsyncResult.value($.queries.pullRequestDetail))

  return change._tag === 'AutoMerge' &&
    detail !== undefined &&
    actionSlot(pullRequestKey(detail.pullRequest)) === slot
    ? { slot, method: change.method, observedAt: detail.pullRequest.observedAt }
    : $.model.pullRequests.page.autoMerge
}

const reverted = (page: PullRequestPage, slot: string, change: PullRequestChange) =>
  change._tag === 'View' ? settledViewed(page, slot, change.path, true, change.viewed) : page

const settled = AppDef.update('SettledPullRequestChange', ($, { slot, sequence, change, error }) =>
  paged($, (page) => {
    const next = settledChange(page, sequence, error)

    return error === null
      ? { ...accepted(next, slot, change), autoMerge: confirmedAutoMerge($, slot, change) }
      : reverted(next, slot, change)
  }),
)

const conversationOf = (detail: PullRequestDetail, conversation: string) =>
  detail.activity.find((entry) => entry._tag === 'Conversation' && entry.id === conversation)

const requestedHelp = AppDef.update(
  'RequestedConversationHelp',
  ($, { id, conversation, newInputId }) => {
    const { pullRequestDetail: detail } = $.queries
    const shown = shownOf($, id)

    if (!writable($, id) || shown?.linked?.current !== true || !AsyncResult.isSuccess(detail)) {
      return $.model
    }

    const found = conversationOf(detail.value, conversation)

    return found?._tag === 'Conversation' &&
      pullRequestKey(detail.value.pullRequest) === pullRequestKey(shown.target)
      ? delivered($, id, conversationPrompt(shown.linked.pullRequest, found), newInputId)
      : $.model
  },
)

const currentLineSlot = ($: AppUpdate) => {
  const id = selectedId($.queries.workspace, $.model, $.props.selected)

  if (id === undefined) {
    return undefined
  }

  return lineSubject($, id).slot
}

const clearedLine = ($: AppUpdate, slot: string, body: string) =>
  paged($, (page) => {
    const next = withoutText(withoutLineFailure(page, slot), slot, body.trim())

    return currentLineSlot($) === slot ? { ...next, ...clearedDiffSelection } : next
  })

const lineSubject = ($: AppUpdate, id: ThreadId) => {
  const run = shownRun($.model.pullRequests.page, id)

  if (run) {
    return {
      shown: undefined,
      run,
      slot: lineSlot(id, run.runId),
      files: $.queries.runFiles,
      current: true,
    }
  }

  const shown = shownOf($, id)

  return {
    shown,
    run,
    slot: lineSlot(id, shown && pullRequestKey(shown.target)),
    files: shown ? $.queries.diffFiles : $.queries.checkoutFiles,
    current: selectionMatches($.model, id, $.queries, shown !== undefined),
  }
}

const lineDraft = ($: AppUpdate, id: ThreadId) => {
  const { page } = $.model.pullRequests
  const { shown, run, slot, files, current } = lineSubject($, id)

  if (!current) {
    return undefined
  }

  const body = page.texts[slot] ?? ''

  const ready =
    writable($, id) && body.trim() !== '' && !sendingChange(page, slot) && !files.waiting

  return ready && page.selection !== null && AsyncResult.isSuccess(files)
    ? { range: page.selection, body, slot, shown, run, head: files.value.head }
    : undefined
}

type LineDraft = NonNullable<ReturnType<typeof lineDraft>>

const postedLine = (
  $: AppUpdate,
  id: ThreadId,
  { range, body, slot, head }: LineDraft,
  target: PullRequestTarget,
  deliver: boolean,
  newInputId: InputId,
) => {
  const { sequence } = $.model.pullRequests.page

  if (head === null) {
    return $.model
  }

  const settle = (error: string | null) =>
    AppMessage.SettledLinePost({
      id,
      sequence,
      post: { range, body, target, deliver, newInputId },
      error,
    })

  return paged($, (page) => startedChange(page, slot, { selection: range, alsoPost: deliver })).run(
    SendPullRequestChange.make({
      id,
      target,
      change: { _tag: 'LineComment', ...range, head, body: body.trim() },
    }).pipe(
      Command.match({
        onSuccess: () => settle(null),
        onFailure: (error) => settle(requestFailure(error)),
      }),
    ),
  )
}

const agentLine = (
  $: AppUpdate,
  id: ThreadId,
  newInputId: InputId,
  { range, body, slot }: Pick<LineDraft, 'range' | 'body' | 'slot'>,
  target: LineTarget,
  post?: () => ReturnType<typeof postedLine>,
) => {
  const delivery = preparedDelivery($, id, linePrompt(range, body, target), newInputId, 'Line')

  if (post && (delivery.send || delivery.busy)) {
    return post()
  }

  if (delivery.send === undefined) {
    const error = delivery.error ?? 'This request is already pending.'

    return paged($, (page) =>
      failedLine(page, slot, { selection: range, alsoPost: post !== undefined }, error),
    )
  }

  return delivery.send((next) => clearedLine(next, slot, body))
}

const submittedLine = AppDef.update('SubmittedLineComment', ($, { id, newInputId }) => {
  const draft = lineDraft($, id)

  if (draft === undefined) {
    return $.model
  }

  const { shown, run } = draft

  if (shown !== undefined && shown.linked?.current !== true) {
    return postedLine($, id, draft, shown.target, false, newInputId)
  }

  const post =
    shown !== undefined && $.model.pullRequests.page.alsoPost
      ? () => postedLine($, id, draft, shown.target, true, newInputId)
      : undefined

  return agentLine($, id, newInputId, draft, run ? 'Run' : shown?.target, post)
})

const settledLine = AppDef.update('SettledLinePost', ($, { id, sequence, post, error }) => {
  const { range, body, target, deliver, newInputId } = post
  const slot = lineSlot(id, pullRequestKey(target))

  const next = paged($, (page) => {
    const current = settledChange(page, sequence, error)

    return error === null
      ? {
          ...current,
          revision: current.revision + 1,
          alsoPost: currentLineSlot($) !== slot && current.alsoPost,
        }
      : current
  })

  if (error !== null) {
    return next
  }

  return $.combine(
    () => next,
    ($) =>
      deliver
        ? agentLine($, id, newInputId, { range, body, slot }, target)
        : clearedLine($, slot, body),
  )
})

const pickedFile = ($: AppUpdate, path: string) =>
  paged($, (page) => ({
    ...revealedFile(page, path, 'start'),
    folds: { ...page.folds, [path]: true },
  }))

export const pullRequestPageUpdates = {
  OpenedPullRequestView: openedView,
  OpenedRunChanges: openedRun,
  ReturnedToPullRequests: AppDef.update('ReturnedToPullRequests', ($) =>
    $.evolve({ workerPanel: (panel) => openedPullRequestView(panel, 'Pulls') }).run(
      HtmlCommand.focus(ListedRow, ({ found }) =>
        found ? Component.noop : AppMessage.MissedListedRow(),
      ),
    ),
  ),
  MissedListedRow: AppDef.update('MissedListedRow', ($) =>
    $.evolve({}).run(HtmlCommand.focus(PullsTab, () => Component.noop)),
  ),
  ShownPullRequest: AppDef.update('ShownPullRequest', ($, { id, target }) =>
    $.evolve({
      workerPanel: (panel) =>
        panel.view === 'Changes' ? panel : openedPullRequestView(panel, 'PullRequest'),
      pullRequests: () => ({
        ...$.model.pullRequests,
        page: {
          ...openedPage($.model.pullRequests.page, { id, target }),
          ...changeOf($.model.pullRequests.page, lineSlot(id, pullRequestKey(target)))?.line,
        },
      }),
    }),
  ),
  ChangedPagePopover: AppDef.update('ChangedPagePopover', ($, { popover }) =>
    paged($, (page) => ({ ...page, popover })),
  ),
  ToggledPageChecks: AppDef.update('ToggledPageChecks', ($, { open }) =>
    paged($, (page) => ({ ...page, checks: open })),
  ),
  PickedActivityFilter: AppDef.update('PickedActivityFilter', ($, { filter }) =>
    paged($, (page) => ({
      ...page,
      activity: filter,
      older: false,
      focused: null,
      popover: null,
    })),
  ),
  ToggledOlderActivity: AppDef.update('ToggledOlderActivity', ($, { open }) =>
    paged($, (page) => ({ ...page, older: open })),
  ),
  FocusedActivityEntry: AppDef.update('FocusedActivityEntry', ($, { entry }) =>
    $.model.pullRequests.page.focused === entry
      ? $.model
      : paged($, (page) => ({ ...page, focused: entry })),
  ),
  PickedDiffFile: AppDef.update('PickedDiffFile', ($, { path }) => pickedFile($, path)),
  OpenedConversationDiff: AppDef.update('OpenedConversationDiff', ($, { path }) =>
    $.combine(
      ($) => pickedFile($, path),
      ($) => $.evolve({ workerPanel: (panel) => openedPullRequestView(panel, 'Changes') }),
    ),
  ),
  ShownMoreLines: AppDef.update('ShownMoreLines', ($, { path }) =>
    paged($, (page) => ({
      ...page,
      rows: { ...page.rows, [path]: rowsOf(page, path) + rowLimit },
    })),
  ),
  FoldedDiffFiles: AppDef.update('FoldedDiffFiles', ($, { paths, open }) =>
    paged($, (page) => ({
      ...(paths.length === 1 && paths[0] !== undefined && !open
        ? revealedFile(page, paths[0], 'nearest')
        : page),
      folds: { ...page.folds, ...Object.fromEntries(paths.map((path) => [path, open])) },
    })),
  ),
  ToggledDiffFolder: AppDef.update('ToggledDiffFolder', ($, { path, open }) =>
    paged($, (page) => ({ ...page, folders: { ...page.folders, [path]: open } })),
  ),
  ToggledDiffTree: AppDef.update('ToggledDiffTree', ($, { open }) =>
    paged($, (page) => ({ ...page, tree: open })),
  ),
  ChangedDiffLayout: AppDef.update('ChangedDiffLayout', ($, { split }) =>
    $.evolve({ workerPanel: (panel) => ({ ...panel, splitDiff: split }) }).run(
      savedDiffLayout(split),
    ),
  ),
  SelectedDiffLine: AppDef.update('SelectedDiffLine', ($, { id, ...line }) => {
    const { shown, run, slot, current } = lineSubject($, id)

    const selectedPatch =
      shown || run ? null : localPatch($.model, id, $.queries.checkoutFiles, line.path)

    return sendingChange($.model.pullRequests.page, slot)
      ? $.model
      : paged($, (page) => ({
          ...withoutLineFailure(page, slot),
          selectedPatch,
          selection: selectedLines(current ? page.selection : null, line),
        })).run(HtmlCommand.focus(LineField, () => Component.noop))
  }),
  ClearedDiffSelection: AppDef.update('ClearedDiffSelection', ($) => {
    const slot = currentLineSlot($)

    return paged($, (page) => ({
      ...(slot === undefined ? page : withoutLineFailure(page, slot)),
      ...clearedDiffSelection,
    }))
  }),
  ToggledGitHubPost: AppDef.update('ToggledGitHubPost', ($) =>
    paged($, (page) => toggledPost(page, currentLineSlot($))),
  ),
  ToggledActivityEntry: AppDef.update('ToggledActivityEntry', ($, { entries, open }) =>
    paged($, (page) => toggledEntry(page, entries, open)),
  ),
  OpenedReply: AppDef.update('OpenedReply', ($, { conversation }) =>
    $.combine(
      ($) => paged($, (page) => openedReply(page, conversation)),
      ($) =>
        conversation === null
          ? $.model
          : $.evolve({
              workerPanel: (panel) => openedPullRequestView(panel, 'PullRequest'),
            }).run(HtmlCommand.focus(ReplyField, () => Component.noop)),
    ),
  ),
  EditedPageText: AppDef.update('EditedPageText', ($, { slot, text }) =>
    paged($, (page) => ({
      ...withoutLineFailure(page, slot),
      texts: { ...page.texts, [slot]: text },
    })),
  ),
  RequestedPullRequestChange: requested,
  SettledPullRequestChange: settled,
  RefreshedPullRequestPage: refreshed,
  RequestedConversationHelp: requestedHelp,
  SubmittedLineComment: submittedLine,
  SettledLinePost: settledLine,
}
