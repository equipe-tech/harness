import { ThreadId } from '@harness/contracts/ids'
import type {
  CheckoutChanges,
  LinkedPullRequest,
  PullRequest,
  PullRequestBadge,
  PullRequestLayer,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import type { PullRequestDetail } from '@harness/contracts/pull-request-detail'

import { pullRequestVerdict } from './pull-request-verdict.ts'

export const commit = (character: string) => character.repeat(40)

export const layer = (
  number: number,
  change: Partial<PullRequestLayer> = {},
): PullRequestLayer => ({
  number,
  title: `Layer ${number}`,
  url: `https://github.com/acme/app/pull/${number}`,
  state: 'Open',
  branch: `feat/layer-${number}`,
  headRepository: { owner: 'acme', name: 'app' },
  head: commit('a'),
  checks: 'Passing',
  review: 'Approved',
  unresolved: 0,
  merge: 'Clean',
  ...change,
})

const pullRequest = (change: Partial<PullRequest> = {}): PullRequest => ({
  ...layer(change.number ?? 236),
  owner: 'acme',
  name: 'app',
  base: 'main',
  checkRuns: [],
  additions: 12,
  deletions: 3,
  changedFiles: 2,
  updatedAt: 0,
  observedAt: 0,
  stack: null,
  queue: null,
  usesQueue: false,
  canMerge: true,
  methods: ['Squash'],
  ...change,
})

export const linked = (
  change: Partial<PullRequest> = {},
  link: Partial<LinkedPullRequest> = {},
): LinkedPullRequest => ({
  source: 'Branch',
  current: true,
  pullRequest: pullRequest(change),
  restack: null,
  layerThreads: [],
  ...link,
})

export const clean: CheckoutChanges = {
  files: [],
  total: 0,
  additions: 0,
  deletions: 0,
  published: true,
  ahead: 0,
  behind: 0,
}

export const verdictOf = (subject: LinkedPullRequest) =>
  pullRequestVerdict({
    linked: subject,
    owned: true,
    detail: null,
    hold: null,
    repository: null,
    merging: false,
    now: 0,
    time: String,
  })

export const environment = (change: Partial<ThreadEnvironment> = {}): ThreadEnvironment => ({
  id: ThreadId.make('alpha'),
  cwd: '/work/app',
  worktree: true,
  branch: 'feat/layer-236',
  repository: { owner: 'acme', name: 'app' },
  changes: clean,
  pullRequests: [linked()],
  checked: true,
  merge: null,
  hold: null,
  ...change,
})

export const badge = (change: Partial<PullRequestBadge> = {}): PullRequestBadge => ({
  id: ThreadId.make('alpha'),
  number: 236,
  state: 'Open',
  status: { kind: 'Ready' },
  stale: false,
  others: 0,
  ...change,
})

export const pullRequestDetail = (
  { pullRequest }: LinkedPullRequest,
  change: Partial<PullRequestDetail> = {},
): PullRequestDetail => ({
  pullRequest,
  author: 'nothingrotf',
  createdAt: 0,
  body: '',
  ended: null,
  behindBy: 0,
  reviewers: [],
  suggested: [],
  comments: 0,
  openConversations: 0,
  activity: [],
  omitted: false,
  autoMerge: null,
  canAutoMerge: false,
  canReopen: false,
  canDeleteBranch: false,
  ...change,
})
