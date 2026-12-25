import type { ThreadId } from '@harness/contracts/ids'
import type {
  LinkedPullRequest,
  MergePullRequest,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { pullRequestLinkUpdates, writable } from './app-pull-request-link.ts'
import { selectedId } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import { mergeable } from './workspace/pull-request-action.ts'
import {
  ReadyPullRequest,
  RefreshEnvironment,
  SendPullRequestMerge,
  UnlinkThreadPullRequest,
} from './workspace/pull-request-commands.ts'
import { requestFailure } from './workspace/pull-request-failure.ts'
import {
  awaits,
  currentEnvironment,
  environmentOf,
  landingOf,
  linkedByKey,
  methodFor,
  pullRequestKey,
  requestOf,
  withRequest,
} from './workspace/pull-request-state.ts'
import type { PullRequestPanel, PullRequestRequest } from './workspace/pull-request-state.ts'
import { CopyText } from './workspace/thread-organization.ts'

const closedMerge = AppDef.update('ClosedMergeDialog', ($) => {
  const { workspace } = $.queries
  const offline = AsyncResult.isSuccess(workspace) && workspace.value.reconnecting === true

  return $.model.pullRequests.merge?.sending === true && !offline
    ? $.model
    : $.evolve({ pullRequests: () => ({ ...$.model.pullRequests, merge: null }) })
})

type Update = Parameters<typeof closedMerge>[0]

const changed = ($: Update, panel: Partial<PullRequestPanel>) =>
  $.evolve({ pullRequests: () => ({ ...$.model.pullRequests, ...panel }) })

const settled = (
  panel: PullRequestPanel,
  request: Omit<PullRequestRequest, 'detail'>,
  detail: string,
) => withRequest(panel.requests, { ...request, detail })

const holds = (request: PullRequestRequest, environment: ThreadEnvironment) =>
  request.status === 'Pending' ||
  request.status === 'Confirming' ||
  (request.status === 'Done' && awaits(environment, request))

const busy = (panel: PullRequestPanel, { pullRequest }: LinkedPullRequest, id: ThreadId) => {
  const environment = environmentOf(panel, id)?.value

  return (['Ready', 'Merge', 'Unlink'] as const).some((kind) => {
    const request = requestOf(panel, id, pullRequestKey(pullRequest), kind)

    return !!environment && request !== undefined && holds(request, environment)
  })
}

const target = ({ pullRequest: { owner, name, number } }: LinkedPullRequest) => ({
  owner,
  name,
  number,
})

const idle = ($: Update, id: ThreadId, key: string) => {
  const linked = linkedByKey($.model.pullRequests, id, key)

  return linked !== undefined && writable($, id) && !busy($.model.pullRequests, linked, id)
    ? linked
    : undefined
}

const idleOnCurrent = ($: Update, id: ThreadId, key: string) =>
  currentEnvironment($.model.pullRequests, id) === null ? undefined : idle($, id, key)

const pending = ($: Update, id: ThreadId, pullRequest: string, kind: PullRequestRequest['kind']) =>
  changed($, {
    requests: settled($.model.pullRequests, { id, pullRequest, kind, status: 'Pending' }, ''),
    menu: null,
    notice: null,
  })

const answered = (id: ThreadId, pullRequest: string, kind: 'Ready' | 'Unlink' | 'Refresh') => ({
  onSuccess: () => AppMessage.SettledPullRequestRequest({ id, pullRequest, kind, error: null }),
  onFailure: (error: Parameters<typeof requestFailure>[0]) =>
    AppMessage.SettledPullRequestRequest({ id, pullRequest, kind, error: requestFailure(error) }),
})

const requestedReady = AppDef.update('RequestedPullRequestReady', ($, { id, pullRequest: key }) => {
  const linked = idleOnCurrent($, id, key)

  return linked === undefined || linked.pullRequest.state !== 'Draft'
    ? $.model
    : pending($, id, key, 'Ready').run(
        ReadyPullRequest.make({ id, target: target(linked), head: linked.pullRequest.head }).pipe(
          Command.match(answered(id, key, 'Ready')),
        ),
      )
})

const requestedUnlink = AppDef.update(
  'RequestedPullRequestUnlink',
  ($, { id, pullRequest: key }) => {
    const linked = idle($, id, key)

    return linked === undefined
      ? $.evolve({ pullRequests: () => ({ ...$.model.pullRequests, menu: null }) })
      : pending($, id, key, 'Unlink').run(
          UnlinkThreadPullRequest.make({ id, target: target(linked) }).pipe(
            Command.match(answered(id, key, 'Unlink')),
          ),
        )
  },
)

const requestedRefresh = AppDef.update(
  'RequestedPullRequestRefresh',
  ($, { id, pullRequest: key }) => {
    if (
      !AsyncResult.isSuccess($.queries.workspace) ||
      selectedId($.queries.workspace, $.model, $.props.selected) !== id ||
      requestOf($.model.pullRequests, id, key, 'Refresh')?.status === 'Pending'
    ) {
      return changed($, { menu: null })
    }

    return pending($, id, key, 'Refresh').run(
      RefreshEnvironment.make({ id }).pipe(Command.match(answered(id, key, 'Refresh'))),
    )
  },
)

const successNotes = { Ready: 'Marked as ready.', Unlink: 'Unlinked.', Refresh: 'Refreshed.' }

const settledRequest = AppDef.update(
  'SettledPullRequestRequest',
  ($, { id, pullRequest, kind, error }) => {
    const panel = $.model.pullRequests

    if (requestOf(panel, id, pullRequest, kind)?.status !== 'Pending') {
      return $.model
    }

    const status = error === null ? 'Done' : 'Failed'

    return changed($, {
      requests: settled(panel, { id, pullRequest, kind, status }, error ?? ''),
      notice: error === null ? { id, text: successNotes[kind] } : panel.notice,
    })
  },
)

const openedMergeDialog = AppDef.update(
  'OpenedMergeDialog',
  ($, { id, pullRequest: key, method }) => {
    const linked = idleOnCurrent($, id, key)
    const panel = $.model.pullRequests

    if (linked === undefined || !mergeable(linked)) {
      return changed($, { menu: null })
    }

    return changed($, {
      menu: null,
      notice: null,
      page: { ...panel.page, popover: null },
      merge: {
        id,
        target: target(linked),
        ...landingOf(linked),
        method: methodFor(linked.pullRequest, method ?? panel.method),
        changed: false,
        reload: null,
        sending: false,
        error: null,
      },
    })
  },
)

const confirmedMerge = AppDef.update('ConfirmedMerge', ($) => {
  const panel = $.model.pullRequests
  const prompt = panel.merge

  if (prompt === null || prompt.sending || prompt.changed) {
    return $.model
  }

  const { id, target: merged, method, head, queued } = prompt
  const key = pullRequestKey(prompt.target)
  const linked = idleOnCurrent($, id, key)

  if (linked === undefined || !mergeable(linked)) {
    return $.model
  }

  const request: MergePullRequest = {
    id,
    target: merged,
    base: prompt.base,
    head,
    queued,
    ...(method !== null && { method }),
  }

  return changed($, {
    requests: settled(panel, { id, pullRequest: key, kind: 'Merge', status: 'Pending' }, ''),
    merge: { ...prompt, sending: true, error: null },
  }).run(
    SendPullRequestMerge.make(request).pipe(
      Command.match({
        onSuccess: (outcome) => AppMessage.MergedPullRequest({ id, pullRequest: key, outcome }),
        onFailure: (error) =>
          AppMessage.FailedMerge({
            id,
            pullRequest: key,
            changed: error._tag === 'PullRequestError' && error.reason === 'Changed',
            detail: requestFailure(error),
          }),
      }),
    ),
  )
})

const outcomeNotes = {
  Merged: 'Merged.',
  Queued: 'Added to the merge queue.',
  Started: 'Merge started.',
}

const promptFor = (panel: PullRequestPanel, id: ThreadId, key: string) =>
  panel.merge?.id === id && pullRequestKey(panel.merge.target) === key ? panel.merge : null

const mergedPullRequest = AppDef.update(
  'MergedPullRequest',
  ($, { id, pullRequest: key, outcome }) => {
    const panel = $.model.pullRequests

    if (requestOf(panel, id, key, 'Merge')?.status !== 'Pending') {
      return $.model
    }

    return changed($, {
      requests: settled(panel, { id, pullRequest: key, kind: 'Merge', status: 'Done' }, ''),
      merge: promptFor(panel, id, key) ? null : panel.merge,
      notice: { id, text: outcomeNotes[outcome] },
    })
  },
)

const staleText = 'The pull request changed on GitHub. Reloading it.'

const failedMerge = AppDef.update(
  'FailedMerge',
  ($, { id, pullRequest: key, changed: stale, detail }) => {
    const panel = $.model.pullRequests

    if (requestOf(panel, id, key, 'Merge')?.status !== 'Pending') {
      return $.model
    }

    const prompt = promptFor(panel, id, key)
    const reload = panel.submissions + 1

    const failed = changed($, {
      submissions: reload,
      requests: settled(panel, { id, pullRequest: key, kind: 'Merge', status: 'Failed' }, detail),
      merge:
        prompt === null
          ? panel.merge
          : {
              ...prompt,
              sending: false,
              changed: stale,
              reload: stale ? reload : null,
              error: stale ? staleText : detail,
            },
    })

    return stale
      ? failed.run(
          RefreshEnvironment.make({ id }).pipe(
            Command.match({
              onSuccess: () => Component.noop,
              onFailure: (error) =>
                AppMessage.FailedMergeReload({
                  id,
                  pullRequest: key,
                  reload,
                  detail: requestFailure(error),
                }),
            }),
          ),
        )
      : failed
  },
)

const failedMergeReload = AppDef.update(
  'FailedMergeReload',
  ($, { id, pullRequest: key, reload, detail }) => {
    const prompt = promptFor($.model.pullRequests, id, key)

    return prompt?.reload === reload ? changed($, { merge: { ...prompt, error: detail } }) : $.model
  },
)

export const pullRequestActionUpdates = {
  RequestedPullRequestReady: requestedReady,
  RequestedPullRequestUnlink: requestedUnlink,
  RequestedPullRequestRefresh: requestedRefresh,
  SettledPullRequestRequest: settledRequest,
  ChangedPullRequestMenu: AppDef.update(
    'ChangedPullRequestMenu',
    ($, { id, pullRequest, open }) => {
      const { menu } = $.model.pullRequests

      if (open) {
        return changed($, { menu: { id, pullRequest } })
      }

      return menu?.id === id && menu.pullRequest === pullRequest
        ? changed($, { menu: null })
        : $.model
    },
  ),
  CopiedPullRequestLink: AppDef.update('CopiedPullRequestLink', ($, { id, url }) =>
    changed($, { menu: null, notice: null }).run(
      CopyText.make({ text: url }).pipe(
        Command.match({
          onSuccess: () => AppMessage.SettledPullRequestCopy({ id, copied: true }),
          onFailure: () => AppMessage.SettledPullRequestCopy({ id, copied: false }),
        }),
      ),
    ),
  ),
  SettledPullRequestCopy: AppDef.update('SettledPullRequestCopy', ($, { id, copied }) =>
    changed($, { notice: { id, text: copied ? 'Link copied.' : 'Copy failed.' } }),
  ),
  ...pullRequestLinkUpdates,
  OpenedMergeDialog: openedMergeDialog,
  PickedMergeMethod: AppDef.update('PickedMergeMethod', ($, { method }) => {
    const { merge } = $.model.pullRequests

    return merge === null || merge.sending
      ? $.model
      : changed($, { method, merge: { ...merge, method } })
  }),
  ReviewedMergeChange: AppDef.update('ReviewedMergeChange', ($) => {
    const { merge } = $.model.pullRequests

    return merge === null
      ? $.model
      : changed($, { merge: { ...merge, changed: false, reload: null, error: null } })
  }),
  ConfirmedMerge: confirmedMerge,
  ClosedMergeDialog: closedMerge,
  MergedPullRequest: mergedPullRequest,
  FailedMerge: failedMerge,
  FailedMergeReload: failedMergeReload,
}
