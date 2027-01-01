import type { ThreadId } from '@harness/contracts/ids'
import type {
  LinkedPullRequest,
  MergeMethod,
  PullRequestTarget,
} from '@harness/contracts/pull-request'
import type { PullRequestChange, PullRequestDetail } from '@harness/contracts/pull-request-detail'

import type { AgentAction } from './pull-request-action.ts'
import { actionSlot, changeOf, sendingChange } from './pull-request-page.ts'
import type { ActivityFilter, PagePopover, PullRequestPage } from './pull-request-page.ts'
import { methodFor, pullRequestKey } from './pull-request-state.ts'
import type { PullRequestRequest } from './pull-request-state.ts'
import { mergeStep } from './pull-request-verdict.ts'
import type { Step, Verdict } from './pull-request-verdict.ts'
import { elsewhereMessage, isBusy } from './pull-request-view.ts'
import type { PullRequestActions } from './pull-request-view.ts'

export type PageView = {
  readonly id: ThreadId
  readonly key: string
  readonly target: PullRequestTarget
  readonly linked: LinkedPullRequest
  readonly owned: boolean
  readonly detail: PullRequestDetail | null
  readonly detailFailed: boolean
  readonly verdict: Verdict
  readonly wide: boolean
  readonly listed: boolean
  readonly live: boolean
  readonly current: boolean
  readonly now: number | null
  readonly page: PullRequestPage
  readonly method: MergeMethod | null
  readonly requests: ReadonlyArray<PullRequestRequest>
  readonly archiving: boolean
  readonly asking: (action: AgentAction) => boolean
  readonly notice: string | undefined
}

export type PageActions<M> = {
  readonly base: PullRequestActions<M>
  readonly popover: (popover: PagePopover | null) => M
  readonly mergedWith: (pullRequest: string, method: MergeMethod) => M
  readonly changed: (target: PullRequestTarget, slot: string, change: PullRequestChange) => M
  readonly toggled: (entries: ReadonlyArray<string>, open: boolean) => M
  readonly replied: (conversation: string | null) => M
  readonly edited: (slot: string, text: string) => M
  readonly helped: (conversation: string) => M
  readonly fixed: (pullRequest: string, check: string) => M
  readonly toggledChecks: (open: boolean) => M
  readonly filtered: (filter: ActivityFilter) => M
  readonly toggledOlder: (open: boolean) => M
  readonly focused: (entry: string | null) => M
  readonly openedList: M
  readonly openedChanges: M
  readonly openedDiff: (path: string) => M
  readonly refreshed: M
}

type StepTarget<M> =
  | { readonly href: string }
  | { readonly message: M | undefined; readonly pending: boolean }

export const actionFailure = (view: PageView) => {
  const change = changeOf(view.page, actionSlot(view.key))

  if (change?.status === 'Failed') {
    return change.detail
  }

  return view.requests.findLast(
    ({ pullRequest, status, kind }) =>
      pullRequest === view.key && status === 'Failed' && kind !== 'Refresh',
  )?.detail
}

const requestBusy = ({ requests, key }: PageView, kind: PullRequestRequest['kind']) =>
  isBusy(requests.find((request) => request.pullRequest === key && request.kind === kind)?.status)

export const mergesNow = ({ verdict }: PageView) => mergeStep(verdict) !== undefined

export const sendingAction = ({ page, key }: PageView) => sendingChange(page, actionSlot(key))

export const autoMergeChange = ({ linked, method }: PageView, on: boolean): PullRequestChange => ({
  _tag: 'AutoMerge',
  method: on ? (methodFor(linked.pullRequest, method) ?? 'Merge') : null,
  head: linked.pullRequest.head,
})

const changeStep = (view: PageView, step: Step): PullRequestChange | undefined => {
  switch (step._tag) {
    case 'Reopen':
      return { _tag: 'Reopen' }
    case 'DeleteBranch':
      return { _tag: 'DeleteBranch', head: view.linked.pullRequest.head }
    default:
      return undefined
  }
}

const readStep = <M>(view: PageView, step: Step, actions: PageActions<M>) => {
  switch (step._tag) {
    case 'OpenBlocker':
      return actions.base.opened({ ...view.target, number: step.number })
    case 'Reply':
      return view.live ? actions.replied(step.conversation) : undefined
    case 'Retry':
      return view.live ? actions.refreshed : undefined
    case 'GitHub':
      return actions.base.openedGitHub === false ? undefined : actions.base.openedGitHub
    default:
      return undefined
  }
}

const writeStep = <M>(view: PageView, step: Step, actions: PageActions<M>): StepTarget<M> => {
  const { key } = view

  switch (step._tag) {
    case 'Agent':
      return {
        message: view.current ? actions.base.asked(step.action, key) : undefined,
        pending: view.asking(step.action),
      }
    case 'Elsewhere':
      return { message: elsewhereMessage(step, actions.base), pending: false }
    case 'Ready':
      return { message: actions.base.madeReady(key), pending: requestBusy(view, 'Ready') }
    case 'Merge':
      return { message: actions.base.openedMerge(key), pending: requestBusy(view, 'Merge') }
    case 'Archive':
      return { message: actions.base.archived, pending: view.archiving }
    default:
      return { message: undefined, pending: false }
  }
}

export const stepTarget = <M>(
  view: PageView,
  step: Step,
  actions: PageActions<M>,
): StepTarget<M> => {
  if (step._tag === 'Logs' || step._tag === 'MergeOnGitHub') {
    return { href: step.url }
  }

  const read = readStep(view, step, actions)

  if (read !== undefined || !view.live) {
    return { message: read, pending: false }
  }

  const change = changeStep(view, step)
  const slot = actionSlot(view.key)

  return change === undefined
    ? writeStep(view, step, actions)
    : {
        message: actions.changed(view.target, slot, change),
        pending: sendingAction(view),
      }
}

const confirmed = (detail: PullRequestDetail, { autoMerge }: PullRequestPage) =>
  autoMerge !== null &&
  autoMerge.slot === actionSlot(pullRequestKey(detail.pullRequest)) &&
  detail.pullRequest.observedAt <= autoMerge.observedAt
    ? {
        ...detail,
        autoMerge: autoMerge.method && { method: autoMerge.method },
        canAutoMerge: true,
      }
    : detail

export const detailFor = (
  detail: PullRequestDetail | null,
  target: PullRequestTarget,
  page: PullRequestPage,
) =>
  detail !== null && pullRequestKey(detail.pullRequest) === pullRequestKey(target)
    ? confirmed(detail, page)
    : null
