import type { ThreadId } from '@harness/contracts/ids'
import { PullRequestBadge } from '@harness/contracts/pull-request'
import type { ThreadEnvironment } from '@harness/contracts/pull-request'
import { Effect, Equal, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { checkoutArgs, watchesCheckoutDiff } from './app-pull-request-queries.ts'
import { listedThread, selectedId, startingThread } from './app-queries.ts'
import type { AppScope } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { RefreshCheckoutFiles } from './queries/GetCheckoutFiles.ts'
import { coversThread } from './workspace/inbox.ts'
import { openedPage } from './workspace/pull-request-page.ts'
import type { PullRequestPage } from './workspace/pull-request-page.ts'
import {
  awaits,
  followedMerge,
  pullRequestKey,
  reachesPullRequest,
} from './workspace/pull-request-state.ts'
import type { PullRequestPanel, PullRequestRequest } from './workspace/pull-request-state.ts'
import { PullRequestWatch } from './workspace/services/PullRequestWatch.ts'
import { showsPullRequest } from './workspace/worker-panel.ts'

const sameBadge = Schema.toEquivalence(PullRequestBadge)

const badgeSubscription = (generation: number) =>
  Subscription.make('pull-request-badges', [generation], () =>
    Stream.unwrap(Effect.map(PullRequestWatch, (watch) => watch.badges)).pipe(
      Stream.map((badges) => AppMessage.ReceivedPullRequestBadges({ badges })),
      Stream.catch(() => Stream.empty),
    ),
  )

const environmentSubscription = (
  id: ThreadId,
  attempt: number,
  generation: number,
  watchDiff: boolean,
) =>
  Subscription.make(
    watchDiff ? 'checkout-environment' : 'thread-environment',
    [id, attempt, generation],
    ([thread]) =>
      Stream.unwrap(
        Effect.map(PullRequestWatch, (watch) => watch.environment(thread, watchDiff)),
      ).pipe(
        Stream.map((value) => AppMessage.ReceivedEnvironment({ id: thread, value, failed: false })),
        Stream.catch(() =>
          Stream.make(AppMessage.ReceivedEnvironment({ id: thread, value: null, failed: true })),
        ),
        Stream.prepend([AppMessage.StartedEnvironmentWatch({ id: thread })]),
      ),
  )

const showsEnvironment = ({
  settings,
  inboxOpen,
  composing,
  workerPanel,
  pullRequests,
}: AppModel) =>
  !coversThread({ settings, inboxOpen }) &&
  !composing &&
  ((workerPanel.open && workerPanel.view === 'Overview') ||
    showsPullRequest(workerPanel) ||
    pullRequests.merge !== null)

const watchedThread = ({ model, props, queries }: AppScope) => {
  const id = showsEnvironment(model)
    ? selectedId(queries.workspace, model, props.selected)
    : undefined

  return id === undefined ||
    startingThread(queries, id) ||
    listedThread(queries.workspace, id)?.coordinator !== undefined
    ? undefined
    : id
}

export const watchGeneration = (workspace: AppScope['queries']['workspace']) =>
  AsyncResult.isSuccess(workspace) ? (workspace.value.reconnectGeneration ?? 0) : null

export const pullRequestSubscriptions = (scope: AppScope) => {
  const generation = watchGeneration(scope.queries.workspace)

  if (generation === null) {
    return []
  }

  const id = watchedThread(scope)

  return [
    badgeSubscription(generation),
    id !== undefined &&
      environmentSubscription(
        id,
        scope.model.pullRequests.attempt,
        generation,
        watchesCheckoutDiff(scope, id),
      ),
  ]
}

const receivedBadges = AppDef.update('ReceivedPullRequestBadges', ($, { badges }) => {
  const previous = $.model.pullRequestBadges

  const next = Object.fromEntries(
    badges.map((badge) => {
      const known = previous[badge.id]

      return [badge.id, known !== undefined && sameBadge(known, badge) ? known : badge]
    }),
  )

  const unchanged =
    Object.keys(next).length === Object.keys(previous).length &&
    Object.entries(next).every(([id, badge]) => previous[id] === badge)

  return unchanged ? $.model : $.evolve({ pullRequestBadges: () => next })
})

const keptMenu = (
  { menu }: PullRequestPanel,
  id: ThreadId,
  environment: ThreadEnvironment | null,
) =>
  menu?.id === id &&
  environment?.pullRequests.some(
    ({ pullRequest }) => pullRequestKey(pullRequest) === menu.pullRequest,
  ) === true
    ? menu
    : null

const released = (
  request: PullRequestRequest,
  value: ThreadEnvironment,
  previous: ThreadEnvironment | null,
) =>
  request.status === 'Confirming' ||
  (request.status === 'Done' &&
    !(awaits(value, request) && (previous === null || awaits(previous, request))))

const followedPage = (
  page: PullRequestPage,
  id: ThreadId,
  { checked, pullRequests }: ThreadEnvironment,
) =>
  checked && page.shown?.id === id && !reachesPullRequest(pullRequests, page.shown.target)
    ? openedPage(page, null)
    : page

const changedDiff = (before: ThreadEnvironment | null, after: ThreadEnvironment | null) =>
  before !== null &&
  after !== null &&
  before.cwd === after.cwd &&
  after.diffRevision !== null &&
  (after.diffRevision === undefined
    ? !Equal.equals(before.changes, after.changes)
    : before.diffRevision !== after.diffRevision)

const receivedEnvironment = AppDef.update('ReceivedEnvironment', ($, { id, value, failed }) => {
  if (selectedId($.queries.workspace, $.model, $.props.selected) !== id) {
    return $.model
  }

  const panel = $.model.pullRequests
  const previous = panel.snapshot?.id === id ? panel.snapshot.value : null
  const status = failed ? 'Failed' : value === null ? 'Unsupported' : 'Loaded'

  const next = $.evolve({
    pullRequests: () => ({
      ...panel,
      snapshot: { id, status, value: failed ? previous : value, current: !failed },
      requests:
        value === null
          ? panel.requests
          : panel.requests.filter(
              (request) => request.id !== id || !released(request, value, previous),
            ),
      merge: value === null ? panel.merge : followedMerge(panel.merge, id, value),
      menu: keptMenu(panel, id, failed ? previous : value),
      page: value === null ? panel.page : followedPage(panel.page, id, value),
    }),
  })

  const args = checkoutArgs($, id)

  return args && changedDiff(previous, value) ? next.run(RefreshCheckoutFiles.make(args)) : next
})

const startedWatch = AppDef.update('StartedEnvironmentWatch', ($, { id }) => {
  const panel = $.model.pullRequests
  const { snapshot } = panel

  return $.evolve({
    pullRequests: () => ({
      ...panel,
      snapshot: snapshot?.id === id ? { ...snapshot, current: false } : snapshot,
      requests: panel.requests.map((request) =>
        request.id === id && request.status === 'Done'
          ? { ...request, status: 'Confirming' as const }
          : request,
      ),
    }),
  })
})

export const pullRequestWatchUpdates = {
  ReceivedPullRequestBadges: receivedBadges,
  StartedEnvironmentWatch: startedWatch,
  ReceivedEnvironment: receivedEnvironment,
  RetriedEnvironment: AppDef.update('RetriedEnvironment', ($) =>
    $.evolve({
      pullRequests: () => ({
        ...$.model.pullRequests,
        attempt: $.model.pullRequests.attempt + 1,
        snapshot: null,
      }),
    }),
  ),
}
