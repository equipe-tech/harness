import type {
  PullRequest,
  PullRequestCheck,
  PullRequestHold,
  PullRequestLayer,
} from '@harness/contracts/pull-request'
import type { PullRequestActivity, PullRequestDetail } from '@harness/contracts/pull-request-detail'

import { check, environment, layer, linked, minute, pullRequest } from './preview-pull-request.ts'
import { record } from './preview-recorder.ts'

const project = 'pull-request-cases'
const hour = 60 * minute
const author = 'nothingrotf'

const avatars = {
  octocat: 'https://avatars.githubusercontent.com/u/583231?s=40',
  'github-actions': 'https://avatars.githubusercontent.com/in/15368?s=40',
}

const run = (name: string) => ({
  id: `CR_${name}`,
  url: `https://github.com/equipe-tech/${project}/runs/${name}`,
})

const passingRuns: ReadonlyArray<PullRequestCheck> = [
  check('CI / verify', 'Passing', { ...run('verify'), seconds: 192 }),
  check('CI / unit', 'Passing', { ...run('unit'), seconds: 71 }),
  check('CI / integration', 'Passing', { ...run('integration'), seconds: 248 }),
  check('CI / build', 'Passing', { ...run('build'), seconds: 95 }),
  check('CI / desktop', 'Passing', { ...run('desktop'), seconds: 322 }),
  check('CI / native', 'Passing', { ...run('native'), seconds: 187 }),
  check('Security / secrets', 'Passing', { ...run('secrets'), seconds: 9 }),
  check('Security / dependencies', 'Passing', { ...run('dependencies'), seconds: 24 }),
  check('Title / conventional', 'Passing', { ...run('title'), seconds: 4 }),
  check('Preview / deploy', 'Passing', { ...run('preview'), seconds: 58 }),
  check('Size / bundle', 'Passing', { ...run('bundle'), seconds: 33 }),
]

const skippedRuns: ReadonlyArray<PullRequestCheck> = [
  check('Release / publish', 'Skipped', run('publish')),
  check('CI / diagnose', 'Skipped', run('diagnose')),
]

const body = [
  'Expired command logs stayed on disk because each row rounded its own age.',
  '',
  '### What changed',
  '',
  '- compares the exact age with the retention, once',
  '- keeps the log of a **pinned** command',
  '- moves the retention rule to `retentionFor`',
  '',
  '### How to check',
  '',
  'Run `bun test ./packages/commands` and open the runbook.',
].join('\n')

const activityOf = (now: number) => {
  const at = (minutes: number) => now - minutes * minute

  const commit = (id: string, headline: string, minutes: number): PullRequestActivity => ({
    _tag: 'Commit',
    id: id.repeat(40),
    author,
    headline,
    at: at(minutes),
  })

  const said = (name: string, text: string, minutes: number): PullRequestActivity => ({
    _tag: 'Comment',
    id: `comment-${minutes}`,
    author: name,
    body: text,
    at: at(minutes),
  })

  const review = (
    name: string,
    state: Extract<PullRequestActivity, { _tag: 'Review' }>['state'],
    text: string,
    minutes: number,
  ): PullRequestActivity => ({
    _tag: 'Review',
    id: `review-${minutes}`,
    author: name,
    state,
    body: text,
    at: at(minutes),
  })

  const conversation = (
    minutes: number,
    comments: Extract<PullRequestActivity, { _tag: 'Conversation' }>['comments'],
    state: { readonly resolved?: boolean; readonly outdated?: boolean } = {},
  ): PullRequestActivity => ({
    _tag: 'Conversation',
    id: `PRRT_${minutes}`,
    path: 'packages/commands/src/retention.ts',
    line: 14,
    resolved: false,
    outdated: false,
    comments,
    omitted: 0,
    at: at(minutes),
    ...state,
  })

  const remark = (name: string, text: string, minutes: number) => ({
    id: `remark-${minutes}`,
    author: name,
    body: text,
    at: at(minutes),
  })

  return { at, commit, said, review, conversation, remark }
}

type CaseChanges = {
  readonly pull?: Partial<PullRequest>
  readonly layer?: Partial<PullRequestLayer>
  readonly detail?: Partial<PullRequestDetail>
  readonly hold?: PullRequestHold
}

export const pullRequestCases = (now: number) => {
  const { at, commit, said, review, conversation, remark } = activityOf(now)

  const opened = [
    commit('a', 'fix(commands): compare the exact age with the retention', 190),
    commit('b', 'test(commands): cover a pinned command', 184),
  ]

  const pullCase = (
    id: string,
    number: number,
    title: string,
    branch: string,
    { pull = {}, layer: layerChanges = {}, detail = {}, hold }: CaseChanges = {},
  ) => {
    const found = pullRequest(now, project, layer(project, number, title, branch, layerChanges), {
      checkRuns: [...passingRuns, ...skippedRuns],
      additions: 184,
      deletions: 46,
      changedFiles: 9,
      methods: ['Squash', 'Merge', 'Rebase'],
      ...pull,
    })

    return {
      id,
      title,
      events: record(id, now - 3 * hour)
        .input('Open a pull request for this change.')
        .after(4)
        .say(`Opened [#${number}](${found.url}).`)
        .end().events,
      environment: environment(id, project, branch, {
        pullRequests: linked(found),
        ...(hold && { hold }),
      }),
      detail: {
        author,
        createdAt: at(192),
        body,
        reviewers: [],
        suggested: ['octocat', 'ayla', 'davi'],
        comments: 0,
        openConversations: 0,
        avatars,
        ...detail,
        activity: (detail.activity ?? opened).toSorted((left, right) => right.at - left.at),
      } satisfies Partial<PullRequestDetail>,
    }
  }

  const approved = {
    reviewers: [
      { name: 'octocat', state: 'Approved' as const },
      { name: 'ayla', state: 'Approved' as const },
    ],
    activity: [
      ...opened,
      review('ayla', 'Approved', '', 95),
      review('octocat', 'Approved', 'Reads well. The runbook matches the rule now.', 40),
    ],
  }

  return [
    pullCase(
      'pr-ready',
      501,
      'fix(commands): expire logs by their exact age',
      'fix/exact-log-age',
      {
        layer: { review: 'Approved' },
        detail: approved,
      },
    ),
    pullCase(
      'pr-checks-failed',
      502,
      'style(web): improve the pull request panel hierarchy',
      'style/improve-pull-request-panel-hierarchy',
      {
        layer: { checks: 'Failing', review: 'ChangesRequested', unresolved: 1, merge: 'Blocked' },
        pull: {
          checkRuns: [
            ...passingRuns,
            check('Review / agent', 'Failing', {
              ...run('agent'),
              summary: '2 findings need an answer',
              seconds: 686,
            }),
            ...skippedRuns,
          ],
        },
        detail: {
          reviewers: [
            { name: 'github-actions', state: 'ChangesRequested' },
            { name: 'ayla', state: 'Requested' },
          ],
          comments: 2,
          openConversations: 1,
          activity: [
            ...opened,
            review('github-actions', 'ChangesRequested', 'Two findings, one of them blocks.', 30),
            conversation(29, [
              remark(
                'github-actions',
                'A pinned command reaches this branch with `closedAt` unset, so the age is `NaN` and the log never expires.',
                29,
              ),
            ]),
          ],
        },
      },
    ),
    pullCase(
      'pr-checks-running',
      503,
      'perf(server): read command logs in one query',
      'perf/one-log-query',
      {
        layer: { checks: 'Pending', review: 'Approved', merge: 'Blocked' },
        pull: {
          checkRuns: [
            ...passingRuns.slice(0, 6),
            check('CI / desktop smoke', 'Pending', run('smoke')),
            check('CI / integration (linux)', 'Pending', run('linux')),
            check('Preview / deploy', 'Pending', { ...run('deploy'), reason: 'Queued' }),
          ],
        },
        detail: { ...approved, autoMerge: { method: 'Squash' } },
      },
    ),
    pullCase(
      'pr-review-comments',
      504,
      'feat(commands): keep the logs of pinned commands',
      'feat/pinned-logs',
      {
        layer: { review: 'ChangesRequested', unresolved: 2, merge: 'Blocked' },
        detail: {
          reviewers: [
            { name: 'octocat', state: 'ChangesRequested' },
            { name: 'ayla', state: 'Approved', commit: 'b'.repeat(40) },
            { name: 'davi', state: 'Requested' },
          ],
          comments: 7,
          openConversations: 2,
          activity: [
            ...opened,
            said('github-actions', 'Preview deployed to **pinned-logs.preview**.', 180),
            conversation(
              170,
              [
                remark('ayla', 'Can this take the clock as an argument?', 170),
                remark(author, 'Yes, it does since the second commit.', 160),
              ],
              { resolved: true },
            ),
            review('ayla', 'Approved', '', 150),
            commit('c', 'refactor(commands): take the clock as an argument', 140),
            conversation(130, [remark('octocat', 'This name says what, not why.', 130)], {
              outdated: true,
            }),
            commit('d', 'docs: describe the retention of pinned commands', 120),
            said(author, 'Ready for another look, @octocat.', 100),
            commit('e', 'fix(commands): read the pin before the age', 90),
            review('octocat', 'ChangesRequested', 'Close. One question about unpinning.', 50),
            conversation(49, [
              remark(
                'octocat',
                'What happens to the log when a command is **unpinned** after a week? It would vanish at once.',
                49,
              ),
              remark(author, 'Good catch. I would start the week again from the unpin.', 20),
            ]),
            said('davi', 'Restarting the week matches the runbook.', 12),
          ],
        },
      },
    ),
    pullCase('pr-conflicts', 505, 'refactor(commands): split the log view', 'refactor/log-view', {
      layer: { merge: 'Conflict', review: 'ChangesRequested', unresolved: 1 },
      detail: {
        reviewers: [{ name: 'octocat', state: 'ChangesRequested' }],
        comments: 1,
        openConversations: 1,
        behindBy: 14,
        activity: [
          ...opened,
          review('octocat', 'ChangesRequested', '', 70),
          conversation(69, [remark('octocat', 'Keep the row height stable here.', 69)]),
        ],
      },
    }),
    pullCase(
      'pr-awaiting-approval',
      506,
      'ci: publish the preview from forks',
      'ci/fork-previews',
      {
        layer: { checks: 'Failing', merge: 'Blocked' },
        pull: {
          checkRuns: [
            ...passingRuns.slice(0, 3),
            check('Preview / deploy', 'Failing', { ...run('deploy'), reason: 'ActionRequired' }),
          ],
        },
      },
    ),
    pullCase('pr-cancelled', 507, 'chore(deps): update shiki', 'chore/update-shiki', {
      layer: { checks: 'Failing', merge: 'Blocked' },
      pull: {
        checkRuns: [
          ...passingRuns.slice(0, 4),
          check('CI / desktop', 'Failing', { ...run('desktop'), reason: 'Cancelled' }),
          check('CI / native', 'Failing', { ...run('native'), reason: 'Cancelled' }),
        ],
      },
    }),
    pullCase(
      'pr-review-required',
      508,
      'feat(server): prune logs on start',
      'feat/prune-on-start',
      { layer: { review: 'Required', merge: 'Blocked' }, detail: { behindBy: 3 } },
    ),
    pullCase('pr-behind', 509, 'fix(web): keep the log scroll position', 'fix/log-scroll', {
      layer: { review: 'Approved', merge: 'Behind' },
      detail: { ...approved, behindBy: 6 },
    }),
    pullCase('pr-draft', 510, 'feat(commands): search inside a log', 'feat/log-search', {
      layer: { state: 'Draft', review: 'None', checks: 'Pending' },
      pull: {
        checkRuns: [
          ...passingRuns.slice(0, 2),
          check('CI / integration', 'Pending', run('integration')),
        ],
      },
    }),
    pullCase('pr-queued', 511, 'fix(server): close idle log files', 'fix/idle-log-files', {
      layer: { review: 'Approved' },
      pull: { usesQueue: true, queue: { position: 2 } },
      detail: approved,
    }),
    pullCase('pr-merged', 512, 'fix(commands): name the log after its command', 'fix/log-names', {
      layer: { state: 'Merged', review: 'Approved', merge: 'Unknown' },
      detail: { ...approved, ended: { by: 'octocat', at: at(8) } },
    }),
    pullCase('pr-closed', 513, 'feat(commands): compress old logs', 'feat/compress-logs', {
      layer: { state: 'Closed', review: 'None', merge: 'Unknown' },
      detail: {
        ended: { by: author, at: now - 5 * hour },
        createdAt: now - 26 * hour,
        activity: [
          {
            _tag: 'Commit',
            id: 'f'.repeat(40),
            author,
            headline: 'feat: gzip',
            at: now - 26 * hour,
          },
          said('ayla', 'Expiring them is enough. Compression adds a step to every read.', 310),
        ],
      },
    }),
    pullCase('pr-offline', 514, 'docs: explain command retention', 'docs/retention', {
      layer: { review: 'Approved' },
      pull: { observedAt: at(6) },
      detail: approved,
      hold: { reason: 'Offline', until: null },
    }),
    pullCase('pr-unresolved', 516, 'fix(commands): read the pin once', 'fix/read-pin-once', {
      layer: { review: 'None', unresolved: 2 },
      detail: {
        comments: 2,
        openConversations: 2,
        activity: [
          ...opened,
          conversation(35, [remark('octocat', 'Can the pin change while this runs?', 35)]),
          conversation(34, [remark('ayla', 'This name says what, not why.', 34)]),
        ],
      },
    }),
    pullCase(
      'pr-no-checks',
      515,
      'refactor(workspace-server): move the retention of background command logs from the view to the command that owns them, so every reader applies the same rule',
      'refactor/move-the-retention-of-background-command-logs-to-the-command-that-owns-them',
      {
        layer: { checks: 'None', review: 'None' },
        pull: { checkRuns: [], base: 'release/2026-12-desktop-hardening' },
        detail: { body: '', activity: opened.slice(0, 1) },
      },
    ),
  ]
}
