import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEnvironment } from '@harness/contracts/pull-request'
import { AsyncResult } from 'effect/reactivity'

import type { WorkspaceResult } from './app-sheet.ts'
import type { AppModel } from './app-state.ts'
import { coversThread } from './workspace/inbox.ts'
import { listsPullRequests } from './workspace/pull-request-list.ts'
import { environmentOf, shownPullRequest } from './workspace/pull-request-state.ts'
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

const checkoutVersion = (environment: ThreadEnvironment | null) => {
  if (!environment?.checked || environment.changes === null) {
    return undefined
  }

  const { total, additions, deletions, ahead } = environment.changes

  return [total, additions, deletions, ahead].join(':')
}

export const filesArgs = (scope: Scope, selected: ThreadId | undefined) => {
  const page = shownPage(scope, selected)

  if (page === undefined || scope.model.workerPanel.view !== 'Changes') {
    return undefined
  }

  const { id, revision, shown } = page

  if (shown !== undefined) {
    return { id, revision, target: shown.target, version: shown.linked?.pullRequest.head ?? '' }
  }

  const version = checkoutVersion(environmentOf(scope.model.pullRequests, id)?.value ?? null)

  return version === undefined ? undefined : { id, revision, target: null, version }
}
