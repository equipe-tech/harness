import { ThreadId } from '@harness/contracts/ids'
import type {
  PullRequest,
  PullRequestLayer,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import { Effect, Layer, Stream } from 'effect'

import { previewPages } from './preview-pull-request-pages.ts'
import { PullRequests } from './pull-requests.ts'
import { badgeOf } from './thread-pull-requests.ts'
import { WorkspaceReader } from './workspace.ts'

const minute = 60 * 1000
const owner = 'equipe-tech'

const layer = (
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

const check = (name: string, state: PullRequest['checkRuns'][number]['state']) => ({
  name,
  state,
  url: null,
})

const passing = [
  { ...check('verify', 'Passing'), seconds: 72 },
  { ...check('test', 'Passing'), seconds: 48 },
  check('e2e', 'Skipped'),
]

const pullRequest = (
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

const environment = (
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

const linked = (found: PullRequest): ThreadEnvironment['pullRequests'] => [
  { source: 'Branch', current: true, pullRequest: found, restack: null, layerThreads: [] },
]

const local = (id: ThreadId, project: string): ThreadEnvironment => ({
  ...environment(id, project, 'next'),
  cwd: `~/Workspaces/${project}`,
  worktree: false,
  repository: null,
})

export const previewPullRequests = (previewTime: number) => {
  const bottom = layer(
    'serra-corretora',
    412,
    'feat(quotes): persist quote drafts',
    'feat/quote-drafts',
    {
      merge: 'Conflict',
      review: 'Approved',
    },
  )

  const middle = layer(
    'serra-corretora',
    413,
    'feat(dossier): version the saved progress',
    'feat/progress-version',
  )

  const top = layer(
    'serra-corretora',
    414,
    'fix(dossier): keep progress on reopen',
    'fix/dossier-progress',
  )

  const stacked = pullRequest(previewTime, 'serra-corretora', top, {
    base: middle.branch,
    stack: {
      source: 'Native',
      number: 3,
      base: 'next',
      position: 3,
      layers: [bottom, middle, top],
    },
  })

  const related = pullRequest(
    previewTime,
    'serra-corretora',
    layer('serra-corretora', 398, 'feat(dossier): show the saved progress', 'feat/progress-bar', {
      state: 'Merged',
      review: 'Approved',
      merge: 'Unknown',
    }),
  )

  const failing = pullRequest(
    previewTime,
    'serra-corretora',
    layer('serra-corretora', 409, 'Select plans by city', 'feat/plan-by-city', {
      checks: 'Failing',
      unresolved: 2,
      merge: 'Blocked',
    }),
    { checkRuns: [check('verify', 'Passing'), check('test', 'Failing'), check('e2e', 'Pending')] },
  )

  const green = pullRequest(
    previewTime,
    'serra-corretora',
    layer('serra-corretora', 401, 'Audit the emission copy', 'audit', { review: 'Approved' }),
  )

  const draft = pullRequest(
    previewTime,
    'vetor-jurimetria',
    layer('vetor-jurimetria', 88, 'Map CNJ numbers to courts', 'feat/cnj-courts', {
      state: 'Draft',
      checks: 'Pending',
      review: 'None',
    }),
    { checkRuns: [check('test', 'Pending')] },
  )

  const merged = pullRequest(
    previewTime,
    'vetor-jurimetria',
    layer('vetor-jurimetria', 81, 'Normalize party names', 'fix/party-names', {
      state: 'Merged',
      review: 'Approved',
      merge: 'Unknown',
    }),
  )

  const limited = pullRequest(
    previewTime,
    'atlas-api',
    layer('atlas-api', 57, 'Rate limit per tenant', 'feat/tenant-limit', { checks: 'Pending' }),
  )

  const rotation = layer(
    'background-commands',
    31,
    'Rotate background command logs',
    'feat/log-rotation',
    { review: 'Approved' },
  )

  const retention = layer(
    'background-commands',
    32,
    'Expire old background command logs',
    'feat/log-retention',
    { review: 'Approved' },
  )

  const ready = pullRequest(previewTime, 'background-commands', retention, {
    base: rotation.branch,
    stack: {
      source: 'Native',
      number: 4,
      base: 'next',
      position: 2,
      layers: [rotation, retention],
    },
  })

  const environments = [
    environment('background-server', 'background-commands', ready.branch, {
      pullRequests: linked(ready),
    }),
    environment('dossier-progress', 'serra-corretora', top.branch, {
      pullRequests: [
        {
          source: 'Branch',
          current: true,
          pullRequest: stacked,
          restack: 'BelowMoved',
          layerThreads: [{ number: top.number, thread: ThreadId.make('dossier-progress') }],
        },
        {
          source: 'Manual',
          current: false,
          pullRequest: related,
          restack: null,
          layerThreads: [],
        },
      ],
    }),
    environment('plan-selection', 'serra-corretora', failing.branch, {
      pullRequests: linked(failing),
    }),
    environment('emission-copy', 'serra-corretora', green.branch, {
      pullRequests: linked(green),
    }),
    environment('court-numbers', 'vetor-jurimetria', draft.branch, {
      pullRequests: linked(draft),
    }),
    environment('party-names', 'vetor-jurimetria', merged.branch, {
      pullRequests: linked(merged),
    }),
    environment('court-index', 'vetor-jurimetria', 'feat/court-index', {
      changes: {
        files: [
          { path: 'src/courts/index.ts', state: 'Modified' },
          { path: 'src/courts/decision-index.ts', state: 'Added' },
          { path: 'src/courts/legacy-index.ts', state: 'Deleted' },
          { path: 'src/courts/aliases.ts', state: 'Renamed' },
          { path: 'notes/índice de decisões.md', state: 'Untracked' },
        ],
        total: 5,
        additions: 96,
        deletions: 41,
        published: false,
        ahead: 0,
        behind: 0,
      },
    }),
    environment('tenant-limit', 'atlas-api', limited.branch, {
      pullRequests: linked(limited),
      hold: { reason: 'RateLimited', until: previewTime + 20 * minute },
    }),
  ]

  const fixtures = new Map(environments.map((entry) => [entry.id, entry]))

  const pages = previewPages(
    environments.flatMap(({ pullRequests }) => pullRequests.map((entry) => entry.pullRequest)),
    previewTime,
  )

  return Layer.effect(
    PullRequests,
    Effect.gen(function* () {
      const reader = yield* WorkspaceReader
      const service = yield* PullRequests

      const watch: PullRequests['Service']['watch'] = (id) =>
        fixtures.has(id)
          ? service.watch(id)
          : Stream.concat(
              Stream.fromEffect(
                Effect.map(reader.GetThread({ id }), ({ project }) => local(id, project)),
              ),
              Stream.never,
            )

      return { ...service, ...pages, watch }
    }),
  ).pipe(
    Layer.provide(
      PullRequests.readOnly(
        environments.flatMap(({ id, pullRequests, hold }) =>
          badgeOf(id, pullRequests, hold !== null),
        ),
        fixtures,
      ),
    ),
  )
}
