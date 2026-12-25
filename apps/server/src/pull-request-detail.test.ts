import { expect, test } from 'bun:test'

import { pull, reply, repository, withGitHub, world } from './github-pull-requests.test-utils.ts'

const at = '2026-12-01T00:00:00Z'
const none = { totalCount: 0, nodes: [] }

const avatar = (path: string) => `https://avatars.githubusercontent.com/${path}?v=4`

const detail = {
  author: { login: 'ana', avatarUrl: avatar('u/1') },
  createdAt: at,
  body: '',
  mergedAt: null,
  mergedBy: null,
  autoMergeRequest: null,
  viewerCanEnableAutoMerge: false,
  viewerCanReopen: false,
  headRef: null,
  baseRef: null,
  latestOpinionatedReviews: {
    nodes: [{ author: { login: 'review-bot', avatarUrl: avatar('in/2') }, state: 'APPROVED' }],
  },
  reviewRequests: {
    nodes: [
      { requestedReviewer: { login: 'davi', avatarUrl: avatar('u/3') } },
      { requestedReviewer: { slug: 'core', teamAvatarUrl: avatar('t/4') } },
      { requestedReviewer: { slug: 'design', teamAvatarUrl: null } },
    ],
  },
  suggestedReviewers: [],
  comments: {
    totalCount: 1,
    nodes: [
      {
        id: 'IC_1',
        author: { login: 'eve', avatarUrl: 'https://evil.example/a.png' },
        body: 'Looks right',
        createdAt: at,
      },
    ],
  },
  reviews: none,
  reviewThreads: none,
  commits: none,
  timelineItems: { nodes: [] },
}

test('carries the GitHub avatars of people, bots and teams and drops other image hosts', async () => {
  const data = { repository: { autoMergeAllowed: false, pullRequest: detail } }

  const state = world({
    repositories: { 'team/app': repository([pull(7, { state: 'MERGED' })]) },
    script: { query: [null, reply(0, { data })] },
  })

  const found = await withGitHub(state, ({ service }) =>
    service.detail({ owner: 'team', name: 'app', number: 7 }),
  )

  expect(found.author).toEqual({
    login: 'ana',
    avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4&s=40',
  })

  expect(found.reviewers).toEqual([
    {
      name: 'review-bot',
      avatarUrl: 'https://avatars.githubusercontent.com/in/2?v=4&s=40',
      state: 'Approved',
    },
    {
      name: 'davi',
      avatarUrl: 'https://avatars.githubusercontent.com/u/3?v=4&s=40',
      state: 'Requested',
    },
    {
      name: 'core',
      avatarUrl: 'https://avatars.githubusercontent.com/t/4?v=4&s=40',
      state: 'Requested',
    },
    { name: 'design', avatarUrl: null, state: 'Requested' },
  ])

  expect(found.activity).toMatchObject([{ author: { login: 'eve', avatarUrl: null } }])
})
