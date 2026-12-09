import { expect, test } from 'bun:test'

import { pushedLabel, repositoryOwners } from './repository-list.ts'

const now = new Date(2026, 11, 9, 12).getTime()

const hour = 60 * 60 * 1000

test('labels a push by its age and falls back to the date after a week', () => {
  expect(
    [0.25, 5, 30, 24 * 8, 24 * 400].map((hours) => pushedLabel(now - hours * hour, now)),
  ).toEqual(['15m ago', '5h ago', '1d ago', 'Dec 1', 'Nov 4, 2025'])
})

test('lists the signed-in account before the organizations', () => {
  const repositories = ['equipe-tech', 'ana', 'serra'].map((owner) => ({
    owner,
    name: 'app',
    private: false,
    language: null,
    pushedAt: null,
    project: null,
  }))

  expect(repositoryOwners(repositories, 'ana')).toEqual(['ana', 'equipe-tech', 'serra'])
})
