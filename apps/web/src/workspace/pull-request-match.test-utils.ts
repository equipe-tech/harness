import type { PullRequestMatch, PullRequestMatches } from '@harness/contracts/pull-request-search'

export const match = (
  number: number,
  fields: Partial<PullRequestMatch> = {},
): PullRequestMatch => ({
  owner: 'acme',
  name: 'widgets',
  number,
  title: `Change ${number}`,
  branch: `feat/${number}`,
  base: 'next',
  state: 'Open',
  author: 'ana',
  updatedAt: 0,
  ...fields,
})

export const matches = (
  pullRequests: ReadonlyArray<PullRequestMatch>,
  fields: Partial<PullRequestMatches> = {},
): PullRequestMatches => ({
  repository: { owner: 'acme', name: 'widgets' },
  hold: null,
  pullRequests,
  linked: [],
  ...fields,
})
