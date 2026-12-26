import { expect, test } from 'bun:test'

import { GitHubStatus } from '@harness/contracts/github-connection'
import { AsyncResult } from 'effect/reactivity'

import { initialClone } from './clone-state.ts'
import { couldMatchRepository, matchArgs, searchText } from './repository-search.ts'

const queries = {
  github: AsyncResult.success(GitHubStatus.cases.SignedIn.make({ login: 'ana', ready: true })),
}

test.each([
  'https://github.com/pingdotgg/t3code/releases/tag/v0.1.18',
  'https://github.com/pingdotgg/t3code/blame/main/README.md#L10',
  'https://github.com/pingdotgg/t3code/raw/refs/heads/main/README.md',
  'https://www.github.com/pingdotgg/t3code/pull/42',
])('looks up the exact repository within the selected account: %s', (search) => {
  const model = { ...initialClone, search, owner: 'PingDotGG' }

  expect(matchArgs({ model, queries })).toEqual([
    { login: 'ana', page: 1, owner: 'PingDotGG', search: 'pingdotgg/t3code' },
  ])

  expect(couldMatchRepository('PingDotGG/t3code', model)).toBe(true)
  expect(couldMatchRepository('PingDotGG/t3code-docs', model)).toBe(false)
  expect(matchArgs({ model: { ...model, owner: 'other' }, queries })).toEqual([])
})

test.each([
  'https://github.com/Team/Atlas/pull/42/files#diff-123',
  'https://github.com/team/atlas/issues/7#issuecomment-12',
  'https://github.com/team/atlas/commit/abc1234',
  'https://github.com/team/atlas/commits/main/',
  'https://github.com/team/atlas/compare/main...team:feature/one',
  'https://github.com/team/atlas/actions/runs/42/job/7',
  'github.com/team/atlas/tree/feature/one',
  'http://github.com/team/atlas/blob/main/src/index.ts?plain=1#L10',
  'https://github.com/team/atlas/branch/feature/one',
  'https://github.com/team/atlas/branches',
  'https://github.com/team/atlas?tab=readme-ov-file#setup',
  'https://github.com/team/atlas/#readme',
])('uses only the repository from a GitHub page: %s', (page) => {
  expect(searchText(page)).toBe('team/atlas')
})

test('looks up the repository from its advisory page', () => {
  const search = 'https://github.com/equipe-tech/harness/security/advisories/new'

  expect(matchArgs({ model: { ...initialClone, search }, queries })).toEqual([
    { login: 'ana', page: 1, search: 'equipe-tech/harness' },
  ])
})

test('skips pull request links without a valid number', () => {
  for (const search of [
    'https://github.com/team/atlas/pull/not-a-number',
    'https://github.com/team/atlas/pull/42x/files',
    'https://github.com/team/atlas/pull/0',
    'https://github.com/team/atlas/pull/',
  ]) {
    expect(matchArgs({ model: { ...initialClone, search }, queries })).toEqual([])
  }
})

test('skips incomplete, unrelated and malformed repository links', () => {
  for (const search of [
    'github.com/team',
    'www.github.com/team',
    'https://other.github.com/team/atlas/pull/42',
    'https://github.com/settings/profile',
    'https://github.com/orgs/team/repositories',
    'https://github.com/team/atlas/not-a-page',
    'https://github.com.evil.example/team/atlas/pull/42',
    'https://github.com@other.example/team/atlas/issues',
    'https://other.example@github.com/team/atlas/releases',
    'https://github.com/team//atlas/tree/main',
    'https://github.com/team/../atlas/releases',
    'https://github.com/team/-atlas/pull/42',
    'https://github.com/team/atlas%2Fother/issues',
    'https://github.com/team/atlas/tree/main/../../other',
    'https://github.com/team/atlas/commits/%2e%2e/other',
    'team/atlas/releases',
  ]) {
    expect(matchArgs({ model: { ...initialClone, search }, queries })).toEqual([])
  }
})
