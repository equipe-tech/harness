import type {
  MergeMethod,
  PullRequest,
  PullRequestCheck,
  PullRequestLayer,
} from '@harness/contracts/pull-request'
import { DateTime, Option, Schema } from 'effect'

import { CheckContextNode } from './pull-request-query.ts'
import type { PullRequestNode, RepositoryNode } from './pull-request-query.ts'

export type PullRequestRecord = typeof PullRequestNode.Type

export type RepositorySettings = {
  readonly owner: string
  readonly name: string
  readonly defaultBranch: string
  readonly parent: { readonly owner: string; readonly name: string } | null
  readonly canMerge: boolean
  readonly methods: ReadonlyArray<MergeMethod>
}

const summaryLength = 200

const writers = new Set(['WRITE', 'MAINTAIN', 'ADMIN'])

export const repositorySettings = (node: typeof RepositoryNode.Type): RepositorySettings => {
  const allowed: ReadonlyArray<{ readonly method: MergeMethod; readonly enabled: boolean }> = [
    { method: 'Merge', enabled: node.mergeCommitAllowed },
    { method: 'Squash', enabled: node.squashMergeAllowed },
    { method: 'Rebase', enabled: node.rebaseMergeAllowed },
  ]

  const preferred = node.viewerDefaultMergeMethod

  return {
    owner: node.owner.login,
    name: node.name,
    defaultBranch: node.defaultBranchRef?.name ?? '',
    parent:
      node.isFork && node.parent !== null
        ? { owner: node.parent.owner.login, name: node.parent.name }
        : null,
    canMerge: node.viewerPermission !== null && writers.has(node.viewerPermission),
    methods: allowed
      .flatMap(({ method, enabled }) => (enabled ? [method] : []))
      .toSorted(
        (left, right) =>
          Number(right.toUpperCase() === preferred) - Number(left.toUpperCase() === preferred),
      ),
  }
}

const decodeContext = Schema.decodeUnknownOption(CheckContextNode)

type CheckContext = typeof CheckContextNode.Type

const secureUrl = (raw: string | null) =>
  raw !== null && URL.parse(raw)?.protocol === 'https:' ? raw : null

const timeOf = (value: string | null) => (value === null ? Number.NaN : Date.parse(value))

const runState = (status: string, conclusion: string | null): PullRequestCheck['state'] => {
  if (status !== 'COMPLETED') {
    return 'Pending'
  }

  switch (conclusion) {
    case 'SUCCESS':
      return 'Passing'
    case 'SKIPPED':
    case 'NEUTRAL':
      return 'Skipped'
    default:
      return 'Failing'
  }
}

const runReason = (status: string, conclusion: string | null): Pick<PullRequestCheck, 'reason'> => {
  if (status !== 'COMPLETED') {
    return status === 'IN_PROGRESS' ? {} : { reason: 'Queued' }
  }

  switch (conclusion) {
    case 'CANCELLED':
      return { reason: 'Cancelled' }
    case 'ACTION_REQUIRED':
      return { reason: 'ActionRequired' }
    default:
      return {}
  }
}

export const statusState = (state: string): Exclude<PullRequestCheck['state'], 'Skipped'> => {
  switch (state) {
    case 'SUCCESS':
      return 'Passing'
    case 'PENDING':
    case 'EXPECTED':
      return 'Pending'
    default:
      return 'Failing'
  }
}

const checkFacts = (title: string | null | undefined, started: number, finished: number) => {
  const summary = title?.replaceAll(/\s+/gu, ' ').trim().slice(0, summaryLength)
  const seconds = Math.round((finished - started) / 1000)

  return { ...(summary && { summary }), ...(seconds >= 0 && { seconds }) }
}

const identity = ({ id }: CheckContext) => (id === undefined ? {} : { id })

const runKey = ({ name, checkSuite }: Extract<CheckContext, { __typename: 'CheckRun' }>) => {
  const { app, workflowRun } = checkSuite ?? {}
  const { workflow, event } = workflowRun ?? {}

  return JSON.stringify([app?.slug, workflow?.id ?? workflow?.name, event, name])
}

const checkRun = (context: CheckContext) => {
  if (context.__typename === 'StatusContext') {
    return {
      key: JSON.stringify([context.context]),
      at: timeOf(context.createdAt),
      check: {
        ...identity(context),
        name: context.context,
        state: statusState(context.state),
        url: secureUrl(context.targetUrl),
      },
    }
  }

  const workflow = context.checkSuite?.workflowRun?.workflow.name
  const started = timeOf(context.startedAt)
  const finished = timeOf(context.completedAt)
  const unstarted = context.status === 'COMPLETED' ? finished || 0 : Number.POSITIVE_INFINITY

  return {
    key: runKey(context),
    at: Number.isNaN(started) ? unstarted : started,
    check: {
      ...identity(context),
      name:
        workflow === undefined || workflow === '' ? context.name : `${workflow} / ${context.name}`,
      state: runState(context.status, context.conclusion),
      ...runReason(context.status, context.conclusion),
      url: secureUrl(context.detailsUrl),
      ...checkFacts(context.title, started, finished),
    },
  }
}

type CheckRun = ReturnType<typeof checkRun>

const supersedes = (run: CheckRun, previous: CheckRun) => {
  const skipped = run.check.state === 'Skipped'

  return skipped === (previous.check.state === 'Skipped') ? run.at >= previous.at : !skipped
}

export const contextsOf = ({ commits, headRefOid }: PullRequestRecord) => {
  const commit = commits.nodes[0]?.commit

  return commit?.oid === undefined || commit.oid === headRefOid
    ? commit?.statusCheckRollup?.contexts
    : undefined
}

const incomplete = (node: PullRequestRecord): Pick<PullRequest, 'checksIncomplete'> => {
  const contexts = contextsOf(node)

  return contexts?.pageInfo.hasNextPage ||
    contexts?.nodes.some((raw) => Option.isNone(decodeContext(raw)))
    ? { checksIncomplete: true }
    : {}
}

const dequeued = ({ timelineItems }: PullRequestRecord): Pick<PullRequest, 'dequeuedAt'> => {
  const removal = timelineItems?.nodes[0]

  return removal ? { dequeuedAt: DateTime.toEpochMillis(removal.createdAt) } : {}
}

const checkRunsOf = (node: PullRequestRecord): ReadonlyArray<PullRequestCheck> => {
  const latest = new Map<string, CheckRun>()

  for (const raw of contextsOf(node)?.nodes ?? []) {
    const context = decodeContext(raw)

    if (Option.isSome(context)) {
      const run = checkRun(context.value)
      const previous = latest.get(run.key)

      if (previous === undefined || supersedes(run, previous)) {
        latest.set(run.key, run)
      }
    }
  }

  return Array.from(latest.values(), ({ check }) => check)
}

const checksState = (node: PullRequestRecord): PullRequestLayer['checks'] => {
  const states = new Set(checkRunsOf(node).map(({ state }) => state))

  if (states.has('Failing')) {
    return 'Failing'
  }

  if (states.has('Pending')) {
    return 'Pending'
  }

  return states.size === 0 || contextsOf(node)?.pageInfo.hasNextPage === true ? 'None' : 'Passing'
}

export const layerState = (
  node: Pick<PullRequestRecord, 'state' | 'isDraft'>,
): PullRequestLayer['state'] => {
  switch (node.state) {
    case 'MERGED':
      return 'Merged'
    case 'CLOSED':
      return 'Closed'
    case 'OPEN':
      return node.isDraft ? 'Draft' : 'Open'
  }
}

export const reviewState = (decision: string | null): PullRequestLayer['review'] => {
  switch (decision) {
    case 'APPROVED':
      return 'Approved'
    case 'CHANGES_REQUESTED':
      return 'ChangesRequested'
    case 'REVIEW_REQUIRED':
      return 'Required'
    default:
      return 'None'
  }
}

const mergeState = ({
  state,
  mergeable,
  mergeStateStatus,
}: PullRequestRecord): PullRequestLayer['merge'] => {
  if (state !== 'OPEN') {
    return 'Unknown'
  }

  if (mergeable === 'CONFLICTING' || mergeStateStatus === 'DIRTY') {
    return 'Conflict'
  }

  if (mergeable === 'UNKNOWN') {
    return 'Unknown'
  }

  return statusMerge(mergeStateStatus)
}

const statusMerge = (status: string): PullRequestLayer['merge'] => {
  switch (status) {
    case 'BEHIND':
      return 'Behind'
    case 'BLOCKED':
      return 'Blocked'
    case 'DRAFT':
    case 'UNSTABLE':
    case 'HAS_HOOKS':
    case 'CLEAN':
      return 'Clean'
    default:
      return 'Unknown'
  }
}

export const layerOf = (node: PullRequestRecord): PullRequestLayer => ({
  number: node.number,
  title: node.title,
  url: node.url,
  state: layerState(node),
  branch: node.headRefName,
  headRepository: node.headRepository && {
    owner: node.headRepository.owner.login,
    name: node.headRepository.name,
  },
  head: node.headRefOid,
  checks: checksState(node),
  review: reviewState(node.reviewDecision),
  unresolved: node.reviewThreads.nodes.filter(({ isResolved }) => !isResolved).length,
  merge: mergeState(node),
})

export const pullRequestOf = (
  node: PullRequestRecord,
  repository: RepositorySettings,
  placed: Pick<PullRequest, 'stack' | 'usesQueue' | 'observedAt'>,
): PullRequest => ({
  ...layerOf(node),
  ...placed,
  id: node.id,
  owner: repository.owner,
  name: repository.name,
  base: node.baseRefName,
  checkRuns: checkRunsOf(node),
  ...incomplete(node),
  additions: node.additions,
  deletions: node.deletions,
  changedFiles: node.changedFiles,
  updatedAt: Date.parse(node.updatedAt),
  ...(node.state === 'MERGED' &&
    node.mergedAt && { mergedAt: DateTime.toEpochMillis(node.mergedAt) }),
  queue: node.isInMergeQueue ? { position: node.mergeQueueEntry?.position ?? null } : null,
  ...dequeued(node),
  canMerge: repository.canMerge,
  methods: repository.methods,
})
