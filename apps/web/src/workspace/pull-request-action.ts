import type { GitHubRemote } from '@harness/contracts/github-links'
import type { ThreadId } from '@harness/contracts/ids'
import { activePullRequest, blockingLayer, openLayersBelow } from '@harness/contracts/pull-request'
import type {
  CheckoutChanges,
  LinkedPullRequest,
  PullRequest,
  PullRequestLayer,
} from '@harness/contracts/pull-request'
import { pullRequestStatus } from '@harness/contracts/pull-request-status'
import { Schema } from 'effect'

import { statusLook } from './pull-request-label.ts'

export const AgentAction = Schema.Literals([
  'Create',
  'Push',
  'Restack',
  'Conflicts',
  'Checks',
  'Review',
  'Update',
])

export type AgentAction = typeof AgentAction.Type

type Elsewhere = {
  readonly _tag: 'Elsewhere'
  readonly number: number
  readonly branch: string
  readonly repository: GitHubRemote | null
  readonly thread: ThreadId | undefined
}

export type PullRequestAction =
  | { readonly _tag: 'Archive' }
  | { readonly _tag: 'Merging' }
  | { readonly _tag: 'Agent'; readonly action: AgentAction }
  | { readonly _tag: 'Ready' }
  | Elsewhere
  | { readonly _tag: 'OpenBlocker'; readonly number: number }
  | { readonly _tag: 'Waiting'; readonly text: string }
  | { readonly _tag: 'Merge'; readonly queue: boolean }
  | { readonly _tag: 'MergeOnGitHub'; readonly url: string }
  | { readonly _tag: 'None' }

export type ActionScope = {
  readonly linked: ReadonlyArray<LinkedPullRequest>
  readonly primary: LinkedPullRequest | undefined
  readonly changes: CheckoutChanges | null
  readonly repository: GitHubRemote | null
  readonly merging: boolean
}

export const checkedOut = (linked: ReadonlyArray<LinkedPullRequest>) =>
  linked.find(({ current, pullRequest }) => current && activePullRequest(pullRequest))

export const primaryPullRequest = (
  linked: ReadonlyArray<LinkedPullRequest>,
  badged: number | undefined,
) =>
  checkedOut(linked) ??
  linked.find(({ pullRequest }) => pullRequest.number === badged) ??
  linked.find(({ source, pullRequest }) => source === 'Branch' && activePullRequest(pullRequest)) ??
  linked.find(({ pullRequest }) => activePullRequest(pullRequest)) ??
  linked[0]

export const mergeLanding = (pullRequest: PullRequest): ReadonlyArray<PullRequestLayer> =>
  pullRequest.stack?.source === 'Native'
    ? [...openLayersBelow(pullRequest), pullRequest]
    : [pullRequest]

const agent = (action: AgentAction) => ({ _tag: 'Agent' as const, action })

const waiting = (text: string) => ({ _tag: 'Waiting' as const, text })

const merge = (pullRequest: PullRequest) => ({
  _tag: 'Merge' as const,
  queue: pullRequest.usesQueue,
})

const landsAlone = (pullRequest: PullRequest) => mergeLanding(pullRequest).length === 1

const queueDecides = ({ usesQueue, review, merge: state }: PullRequest) =>
  usesQueue &&
  (review === 'None' || review === 'Approved') &&
  (state === 'Blocked' || state === 'Behind')

export const mergeable = ({ pullRequest, restack }: LinkedPullRequest) =>
  pullRequest.state === 'Open' &&
  restack === null &&
  pullRequest.queue === null &&
  pullRequest.canMerge &&
  landsAlone(pullRequest) &&
  (pullRequest.merge === 'Clean' || queueDecides(pullRequest))

const updatable = ({ pullRequest, restack }: LinkedPullRequest) =>
  restack === null && !pullRequest.usesQueue && pullRequest.queue === null

export const acceptsRequest = (action: Exclude<AgentAction, 'Create'>, linked: LinkedPullRequest) =>
  linked.current &&
  activePullRequest(linked.pullRequest) &&
  (action !== 'Update' || updatable(linked))

const agentRepairs = ({ pullRequest, restack }: LinkedPullRequest) => [
  ...(restack === null ? [] : [agent('Restack')]),
  ...(pullRequest.merge === 'Conflict' ? [agent('Conflicts')] : []),
  ...(pullRequest.checks === 'Failing' ? [agent('Checks')] : []),
  ...(pullRequest.review === 'ChangesRequested' || pullRequest.unresolved > 0
    ? [agent('Review')]
    : []),
]

const branchUpdate = (linked: LinkedPullRequest) =>
  updatable(linked) && mergeLanding(linked.pullRequest).some(({ merge: m }) => m === 'Behind')
    ? [agent('Update')]
    : []

const needsAgent = (linked: LinkedPullRequest) =>
  agentRepairs(linked).length + branchUpdate(linked).length > 0

const hostedHere = ({ source, pullRequest }: LinkedPullRequest, repository: GitHubRemote | null) =>
  source === 'Branch' ||
  `${repository?.owner}/${repository?.name}`.toLowerCase() ===
    `${pullRequest.owner}/${pullRequest.name}`.toLowerCase()

export const elsewhere = (
  linked: LinkedPullRequest,
  repository: GitHubRemote | null,
): ReadonlyArray<Elsewhere> => {
  const { number, branch, headRepository } = linked.pullRequest
  const thread = linked.layerThreads.find((layer) => layer.number === number)?.thread

  return thread !== undefined || (headRepository !== null && hostedHere(linked, repository))
    ? [{ _tag: 'Elsewhere', number, branch, repository: headRepository, thread }]
    : []
}

const ready = ({ pullRequest }: LinkedPullRequest) =>
  pullRequest.state === 'Draft' ? [{ _tag: 'Ready' as const }] : []

const repairs = (
  linked: LinkedPullRequest,
  repository: GitHubRemote | null,
): ReadonlyArray<PullRequestAction> => {
  if (linked.current) {
    return [...agentRepairs(linked), ...ready(linked), ...branchUpdate(linked)]
  }

  return [...(needsAgent(linked) ? elsewhere(linked, repository) : []), ...ready(linked)]
}

const waitingState = (pullRequest: PullRequest): PullRequestAction => {
  const status = pullRequestStatus(pullRequest)
  const position = pullRequest.queue?.position ?? null

  if (status.kind !== 'Ready') {
    const { text } = statusLook(status)

    return waiting(
      status.kind === 'Queued' && position !== null ? `${text}, position ${position}` : text,
    )
  }

  if (!pullRequest.canMerge) {
    return waiting('You cannot merge this pull request')
  }

  return landsAlone(pullRequest)
    ? merge(pullRequest)
    : { _tag: 'MergeOnGitHub', url: pullRequest.url }
}

const archivable = ({ linked, changes }: ActionScope) =>
  changes !== null &&
  changes.total === 0 &&
  changes.ahead === 0 &&
  linked.every(({ pullRequest }) => !activePullRequest(pullRequest)) &&
  linked.some(({ pullRequest }) => pullRequest.state === 'Merged')

const unsent = ({ changes, repository }: ActionScope) =>
  repository !== null && changes !== null && (changes.total > 0 || changes.ahead > 0)

const remoteAction = (
  linked: LinkedPullRequest,
  repository: GitHubRemote | null,
): PullRequestAction => {
  if (!linked.current && needsAgent(linked)) {
    return elsewhere(linked, repository)[0] ?? waiting('Its branch is not checked out here')
  }

  const [repair] = repairs(linked, repository)

  if (repair !== undefined) {
    return repair
  }

  const blocker = blockingLayer(linked.pullRequest)

  return blocker === undefined
    ? waitingState(linked.pullRequest)
    : { _tag: 'OpenBlocker', number: blocker.number }
}

export const pullRequestAction = (scope: ActionScope): PullRequestAction => {
  const { primary, merging } = scope

  const active =
    primary !== undefined && activePullRequest(primary.pullRequest) ? primary : undefined

  if (archivable(scope)) {
    return { _tag: 'Archive' }
  }

  if (merging) {
    return { _tag: 'Merging' }
  }

  if (unsent(scope)) {
    return agent(checkedOut(scope.linked) === undefined ? 'Create' : 'Push')
  }

  return active === undefined ? { _tag: 'None' } : remoteAction(active, scope.repository)
}

const secondaryActions = (scope: ActionScope): ReadonlyArray<PullRequestAction> => {
  const { primary } = scope
  const main = pullRequestAction(scope)

  if (scope.merging || primary === undefined || !activePullRequest(primary.pullRequest)) {
    return []
  }

  const actions: ReadonlyArray<PullRequestAction> = [
    ...repairs(primary, scope.repository),
    ...(mergeable(primary) ? [merge(primary.pullRequest)] : []),
  ]

  return actions.filter(
    (action) =>
      action._tag !== main._tag ||
      (action._tag === 'Agent' && main._tag === 'Agent' && action.action !== main.action),
  )
}

export const fixAction = ({ primary, merging }: ActionScope) =>
  !merging && primary?.current === true && activePullRequest(primary.pullRequest)
    ? [...agentRepairs(primary), ...branchUpdate(primary)][0]
    : undefined

const menuTags: ReadonlySet<PullRequestAction['_tag']> = new Set([
  'Agent',
  'Archive',
  'Elsewhere',
  'Merge',
  'Ready',
])

export const menuActions = (scope: ActionScope): ReadonlyArray<PullRequestAction> => {
  const fix = fixAction(scope)

  return [pullRequestAction(scope), ...secondaryActions(scope)].filter(
    (action) =>
      menuTags.has(action._tag) && (action._tag !== 'Agent' || action.action !== fix?.action),
  )
}

const agentLabels: Record<AgentAction, string> = {
  Create: 'Create pull request',
  Push: 'Push changes',
  Restack: 'Rebase stack',
  Conflicts: 'Resolve conflicts',
  Checks: 'Fix checks',
  Review: 'Address review',
  Update: 'Update branch',
}

const fixedLabels = { Archive: 'Archive', Merging: 'Merging…', Ready: 'Mark as ready', None: '' }

const elsewhereLabel = ({ number, thread }: Elsewhere) =>
  thread === undefined ? `Open #${number} in a new thread` : `Go to the thread of #${number}`

export const actionLabel = (action: PullRequestAction) => {
  switch (action._tag) {
    case 'Agent':
      return agentLabels[action.action]
    case 'Elsewhere':
      return elsewhereLabel(action)
    case 'OpenBlocker':
      return `Open #${action.number}`
    case 'Merge':
      return action.queue ? 'Add to queue' : 'Merge'
    case 'MergeOnGitHub':
      return 'Merge stack on GitHub'
    case 'Waiting':
      return action.text
    default:
      return fixedLabels[action._tag]
  }
}
