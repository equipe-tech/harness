import type { ThreadId } from '@harness/contracts/ids'
import type {
  LinkedPullRequest,
  PullRequest,
  PullRequestError,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import type { DiffFiles, PullRequestDetail } from '@harness/contracts/pull-request-detail'
import type { ThreadDetail, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import { pullRequestView } from './app-environment.ts'
import type { WorkspaceResult } from './app-sheet.ts'
import type { AppModel } from './app-state.ts'
import { clockTime } from './workspace/components/MessageTime.ts'
import { pullRequestCount } from './workspace/pull-request-list.ts'
import { detailFor } from './workspace/pull-request-page-view.ts'
import type { PageView } from './workspace/pull-request-page-view.ts'
import type { ShownPullRequest } from './workspace/pull-request-page.ts'
import { environmentOf, pullRequestKey } from './workspace/pull-request-state.ts'
import { pullRequestVerdict } from './workspace/pull-request-verdict.ts'

type ActionError = WorkspaceError | PullRequestError

export type PageQueries = {
  readonly detail: AsyncResult.AsyncResult<PullRequestDetail, ActionError>
  readonly diffFiles: AsyncResult.AsyncResult<DiffFiles, ActionError>
  readonly checkoutFiles: AsyncResult.AsyncResult<DiffFiles, WorkspaceError>
  readonly runFiles: AsyncResult.AsyncResult<DiffFiles, WorkspaceError>
}

export type PageScope = {
  readonly workspace: Extract<WorkspaceResult, { _tag: 'Success' }>
  readonly thread: ThreadDetail
  readonly state: AppModel
  readonly queries: PageQueries
  readonly wide: boolean
}

export const failedQuery = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
  AsyncResult.isFailure(result) && !result.waiting

const newestLayer = (read: PullRequest, holder: PullRequest | undefined): PullRequest => {
  const layer = holder?.stack?.layers.find(({ number }) => number === read.number)

  if (holder === undefined || layer === undefined) {
    return read
  }

  const { observedAt = holder.observedAt } = layer

  return observedAt > read.observedAt
    ? {
        ...read,
        checkRuns: layer.checks === read.checks ? read.checkRuns : [],
        ...layer,
        observedAt,
      }
    : read
}

const layerOf = (
  state: AppModel,
  id: ThreadId,
  { target }: ShownPullRequest,
  detail: PullRequestDetail | null,
): LinkedPullRequest | undefined => {
  const key = pullRequestKey(target)

  const holder = environmentOf(state.pullRequests, id)?.value?.pullRequests.find(
    ({ pullRequest }) =>
      pullRequest.stack?.layers.some(
        ({ number }) => pullRequestKey({ ...pullRequest, number }) === key,
      ) === true,
  )

  return (
    detail?.pullRequest && {
      source: holder?.source ?? 'Manual',
      current: false,
      pullRequest: newestLayer(detail.pullRequest, holder?.pullRequest),
      restack: null,
      layerThreads: holder?.layerThreads ?? [],
    }
  )
}

const verdictOf = (
  { state }: PageScope,
  shown: ShownPullRequest,
  environment: ThreadEnvironment | null,
  linked: LinkedPullRequest,
  detail: PullRequestDetail | null,
) => {
  const { hold, repository, merge } = environment ?? { hold: null, repository: null, merge: null }

  return pullRequestVerdict({
    linked,
    owned: shown.linked !== undefined,
    detail,
    hold,
    repository,
    merging: merge?.state === 'Running' && merge.number === shown.target.number,
    now: state.sidebarNow ?? linked.pullRequest.observedAt,
    time: clockTime,
  })
}

export const pageView = (scope: PageScope, shown: ShownPullRequest): PageView | undefined => {
  const { workspace, thread, state, queries, wide } = scope
  const { id } = thread
  const base = pullRequestView(workspace, thread, state)
  const { page } = state.pullRequests

  const detail = detailFor(Option.getOrNull(AsyncResult.value(queries.detail)), shown.target, page)

  const linked = shown.linked ?? layerOf(state, id, shown, detail)

  return (
    linked && {
      id,
      key: pullRequestKey(shown.target),
      target: shown.target,
      linked,
      owned: shown.linked !== undefined,
      detail,
      detailFailed: failedQuery(queries.detail),
      verdict: verdictOf(scope, shown, base.snapshot?.value ?? null, linked, detail),
      wide,
      listed: pullRequestCount(state, id) > 1,
      live: base.live && !base.archived,
      current: base.snapshot?.current === true,
      now: state.sidebarNow,
      page,
      method: state.pullRequests.method,
      requests: base.requests,
      archiving: base.archiving,
      asking: (action) => base.asking(action, linked),
      notice: base.notice,
    }
  )
}
