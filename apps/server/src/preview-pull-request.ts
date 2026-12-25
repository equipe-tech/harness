import { ThreadId } from '@harness/contracts/ids'
import type {
  PullRequest,
  PullRequestCheck,
  PullRequestLayer,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'

export const minute = 60 * 1000

const owner = 'equipe-tech'

export const layer = (
  name: string,
  number: number,
  title: string,
  branch: string,
  changes: Partial<PullRequestLayer> = {},
): PullRequestLayer => ({
  number,
  title,
  url: `https://github.com/${owner}/${name}/pull/${number}`,
  state: 'Open',
  branch,
  headRepository: { owner, name },
  head: number.toString(16).padStart(40, 'a'),
  checks: 'Passing',
  review: 'Required',
  unresolved: 0,
  merge: 'Clean',
  ...changes,
})

export const check = (
  name: string,
  state: PullRequestCheck['state'],
  details: Partial<PullRequestCheck> = {},
): PullRequestCheck => ({
  name,
  state,
  url: null,
  ...details,
})

const passing = [
  { ...check('verify', 'Passing'), seconds: 72 },
  { ...check('test', 'Passing'), seconds: 48 },
  check('e2e', 'Skipped'),
]

export const pullRequest = (
  previewTime: number,
  name: string,
  top: PullRequestLayer,
  changes: Partial<PullRequest> = {},
): PullRequest => ({
  owner,
  name,
  ...top,
  base: 'next',
  checkRuns: passing,
  additions: 128,
  deletions: 37,
  changedFiles: 6,
  updatedAt: previewTime - 4 * minute,
  observedAt: previewTime - minute,
  stack: null,
  queue: null,
  usesQueue: false,
  canMerge: true,
  methods: ['Squash', 'Merge'],
  ...changes,
})

export const environment = (
  id: string,
  project: string,
  branch: string,
  details: Partial<ThreadEnvironment> = {},
): ThreadEnvironment => ({
  id: ThreadId.make(id),
  cwd: `~/.harness/worktrees/${project}/${id}`,
  worktree: true,
  branch,
  repository: { owner, name: project },
  changes: {
    files: [],
    total: 0,
    additions: 0,
    deletions: 0,
    published: true,
    ahead: 0,
    behind: 0,
  },
  pullRequests: [],
  checked: true,
  merge: null,
  hold: null,
  ...details,
})

export const linked = (found: PullRequest): ThreadEnvironment['pullRequests'] => [
  { source: 'Branch', current: true, pullRequest: found, restack: null, layerThreads: [] },
]
