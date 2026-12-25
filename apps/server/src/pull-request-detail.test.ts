import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { GitHubFailure } from './github-graphql.ts'
import { pullRequestDetails } from './pull-request-detail.ts'
import { pullRequest } from './pull-request.fixture.ts'

const target = { owner: 'team', name: 'app', number: 7 }
const reviewed = 'a'.repeat(40)

const empty = { totalCount: 0, nodes: [] }

const node = {
  author: { login: 'author', avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4' },
  createdAt: '2026-12-01T00:00:00Z',
  body: '',
  mergedAt: null,
  mergedBy: null,
  autoMergeRequest: null,
  viewerCanEnableAutoMerge: false,
  viewerCanReopen: false,
  headRef: null,
  baseRef: null,
  latestOpinionatedReviews: {
    nodes: [
      {
        author: { login: 'ayla', avatarUrl: 'https://evil.example/a.png' },
        state: 'APPROVED',
        commit: { oid: reviewed },
      },
      { author: { login: 'bruno' }, state: 'CHANGES_REQUESTED', commit: null },
    ],
  },
  reviewRequests: {
    nodes: [
      {
        requestedReviewer: {
          slug: 'core',
          teamAvatarUrl: 'https://avatars.githubusercontent.com/t/4?v=4',
        },
      },
      { requestedReviewer: { slug: 'design', teamAvatarUrl: null } },
    ],
  },
  suggestedReviewers: [],
  comments: empty,
  reviews: empty,
  reviewThreads: empty,
  commits: empty,
  timelineItems: { nodes: [] },
}

const detail = () => {
  const data = { repository: { autoMergeAllowed: false, pullRequest: node } }

  const failure = new GitHubFailure({
    hold: { reason: 'Offline', until: null },
    detail: 'Unreadable reply',
  })

  return Effect.runPromise(
    pullRequestDetails(
      {
        graphql: () => Effect.succeed({ body: { data }, data, errors: [], status: 200, failure }),
      },
      {
        observe: () =>
          Effect.succeed({
            repository: { owner: 'team', name: 'app' },
            defaultBranch: 'main',
            parent: null,
            branches: new Map(),
            pullRequests: new Map([[7, pullRequest(7, 'feat/review', 'b'.repeat(40))]]),
          }),
      },
    )(target),
  )
}

test('names the commit of a review only when GitHub still has it', async () => {
  const { reviewers } = await detail()

  expect(reviewers).toEqual([
    { name: 'ayla', state: 'Approved', commit: reviewed },
    { name: 'bruno', state: 'ChangesRequested' },
    { name: 'core', state: 'Requested' },
    { name: 'design', state: 'Requested' },
  ])
})

test('keeps the avatars of people and teams only from the GitHub image host', async () => {
  const { avatars } = await detail()

  expect(avatars).toEqual({
    author: 'https://avatars.githubusercontent.com/u/1?v=4&s=40',
    core: 'https://avatars.githubusercontent.com/t/4?v=4&s=40',
  })
})
