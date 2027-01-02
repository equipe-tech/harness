import type { ThreadId } from '@harness/contracts/ids'
import { AsyncResult } from 'effect/reactivity'

import type { PageQueries } from './app-pull-request-page-view.ts'
import type { WorkspaceResult } from './app-sheet.ts'
import type { AppModel } from './app-state.ts'
import { coversThread } from './workspace/inbox.ts'
import { listsPullRequests } from './workspace/pull-request-list.ts'
import { environmentOf, shownPullRequest } from './workspace/pull-request-state.ts'
import { shownRun } from './workspace/run-changes.ts'
import { showsPullRequest } from './workspace/worker-panel.ts'

type Scope = {
  readonly model: AppModel
  readonly queries: { readonly workspace: WorkspaceResult }
}

const shownPage = ({ model, queries }: Scope, id: ThreadId | undefined) =>
  id === undefined ||
  !AsyncResult.isSuccess(queries.workspace) ||
  coversThread(model) ||
  model.composing ||
  !showsPullRequest(model.workerPanel) ||
  listsPullRequests(model, id)
    ? undefined
    : {
        id,
        revision: model.pullRequests.page.revision,
        shown: shownPullRequest(model.pullRequests, id, model.pullRequestBadges[id]?.number),
      }

export const detailArgs = (scope: Scope, selected: ThreadId | undefined) => {
  const page = shownPage(scope, selected)

  return (
    page?.shown && {
      id: page.id,
      target: page.shown.target,
      updatedAt: page.shown.linked?.pullRequest.updatedAt ?? 0,
      revision: page.revision,
    }
  )
}

const changesPage = (scope: Scope, selected: ThreadId | undefined) =>
  scope.model.workerPanel.view === 'Changes' &&
  shownRun(scope.model.pullRequests.page, selected) === undefined
    ? shownPage(scope, selected)
    : undefined

export const runFilesArgs = (scope: Scope, selected: ThreadId | undefined) => {
  const run = shownRun(scope.model.pullRequests.page, selected)

  return run &&
    scope.model.workerPanel.view === 'Changes' &&
    shownPage(scope, selected) !== undefined
    ? { id: run.id, runId: run.runId }
    : undefined
}

export const filesArgs = (scope: Scope, selected: ThreadId | undefined) => {
  const page = changesPage(scope, selected)

  return (
    page?.shown && {
      id: page.id,
      revision: page.revision,
      target: page.shown.target,
      version: page.shown.linked?.pullRequest.head ?? '',
    }
  )
}

export const watchesCheckoutDiff = (scope: Scope, id: ThreadId) => {
  const page = changesPage(scope, id)

  return page !== undefined && page.shown === undefined
}

export const checkoutArgs = (scope: Scope, id: ThreadId | undefined) => {
  if (id === undefined || !watchesCheckoutDiff(scope, id)) {
    return undefined
  }

  const environment = environmentOf(scope.model.pullRequests, id)?.value

  return environment?.checked && environment.changes !== null
    ? { id, cwd: environment.cwd }
    : undefined
}

export const localPatch = (
  model: AppModel,
  id: ThreadId,
  files: PageQueries['checkoutFiles'],
  path: string,
) => {
  const cwd = environmentOf(model.pullRequests, id)?.value?.cwd

  const patch = AsyncResult.isSuccess(files)
    ? files.value.files.find((file) => file.path === path)?.patch
    : undefined

  return cwd !== undefined && patch ? { id, cwd, patch } : null
}

export const selectionMatches = (
  model: AppModel,
  id: ThreadId,
  queries: Pick<PageQueries, 'checkoutFiles'>,
  shown: boolean,
) => {
  const { selection, selectedPatch } = model.pullRequests.page

  if (shown || selection === null) {
    return selectedPatch === null
  }

  const current = localPatch(model, id, queries.checkoutFiles, selection.path)

  return (
    current !== null &&
    selectedPatch?.id === id &&
    selectedPatch.cwd === current.cwd &&
    selectedPatch.patch === current.patch
  )
}
