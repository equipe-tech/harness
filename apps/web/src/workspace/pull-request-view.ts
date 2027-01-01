import type { GitHubRemote } from '@harness/contracts/github-links'
import type { ThreadId } from '@harness/contracts/ids'
import type { LinkedPullRequest, PullRequestTarget } from '@harness/contracts/pull-request'

import type { AgentAction, PullRequestAction } from './pull-request-action.ts'
import type { LinkForm, PullRequestPanel, PullRequestRequest } from './pull-request-state.ts'

export type PullRequestActions<M> = {
  readonly opened: (target: PullRequestTarget) => M
  readonly pickedThread: (id: ThreadId) => M
  readonly openedBranch: ((branch: string, repository: GitHubRemote | null) => M) | false
  readonly asked: (action: AgentAction, pullRequest: string | null) => M
  readonly madeReady: (pullRequest: string) => M
  readonly openedMerge: (pullRequest: string) => M
  readonly archived: M
  readonly changedMenu: (pullRequest: string, open: boolean) => M
  readonly copiedLink: (url: string) => M
  readonly refreshed: (pullRequest: string) => M
  readonly unlinked: (pullRequest: string) => M
  readonly openedLink: M
  readonly editedLink: (text: string) => M
  readonly submittedLink: M
  readonly cancelledLink: M
  readonly retried: M
  readonly toggledOthers: M
  readonly focusedOther: (key: string) => M
  readonly openedGitHub: M | false
}

export type PullRequestView = {
  readonly id: ThreadId
  readonly snapshot: PullRequestPanel['snapshot']
  readonly badged: number | undefined
  readonly requests: ReadonlyArray<PullRequestRequest>
  readonly menu: string | null
  readonly link: LinkForm | null
  readonly asking: (action: AgentAction, linked: LinkedPullRequest | undefined) => boolean
  readonly notice: string | undefined
  readonly live: boolean
  readonly archived: boolean
  readonly archiving: boolean
  readonly expanded: boolean
  readonly focusedRow: string | null
}

export const requestFor = (view: PullRequestView, key: string, kind: PullRequestRequest['kind']) =>
  view.requests.find((request) => request.pullRequest === key && request.kind === kind)

export const isBusy = (status: PullRequestRequest['status'] | undefined) =>
  status === 'Pending' || status === 'Done' || status === 'Confirming'

export const elsewhereMessage = <M>(
  { thread, branch, repository }: Extract<PullRequestAction, { _tag: 'Elsewhere' }>,
  actions: PullRequestActions<M>,
) => {
  if (thread !== undefined) {
    return actions.pickedThread(thread)
  }

  return actions.openedBranch === false ? undefined : actions.openedBranch(branch, repository)
}

const namesCheckout = ({ _tag }: PullRequestAction) =>
  _tag === 'Agent' || _tag === 'Ready' || _tag === 'Merge'

const messageFor = <M>(
  action: PullRequestAction,
  key: string | null,
  actions: PullRequestActions<M>,
) => {
  switch (action._tag) {
    case 'Agent':
      return actions.asked(action.action, action.action === 'Create' ? null : key)
    case 'Elsewhere':
      return elsewhereMessage(action, actions)
    case 'Ready':
      return key === null ? undefined : actions.madeReady(key)
    case 'Merge':
      return key === null ? undefined : actions.openedMerge(key)
    case 'Archive':
      return actions.archived
    default:
      return undefined
  }
}

export const actionMessage = <M>(
  { snapshot }: PullRequestView,
  action: PullRequestAction,
  key: string | null,
  actions: PullRequestActions<M>,
) =>
  snapshot?.current !== true && namesCheckout(action) ? undefined : messageFor(action, key, actions)
