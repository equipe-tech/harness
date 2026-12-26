import type { ThreadId } from '@harness/contracts/ids'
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

const changesPage = (scope: Scope, selected: ThreadId | undefined) =>
  scope.model.workerPanel.view === 'Changes' ? shownPage(scope, selected) : undefined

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

  return environment?.checked && environment.changes !== null && environment.diffRevision !== null
    ? { id, cwd: environment.cwd }
    : undefined
}
