import { expect, test } from 'bun:test'

import { reviewerRows } from './pull-request-reviewers.ts'
import { commit, linked, pullRequestDetail } from './pull-request.test-utils.ts'

test('marks a review of another commit as outdated whatever its date and lists blockers first', () => {
  const rows = reviewerRows(
    pullRequestDetail(linked({ head: commit('b') }), {
      reviewers: [
        { name: 'davi', state: 'Requested' },
        { name: 'bruno', state: 'Approved' },
        { name: 'ayla', state: 'Approved', commit: commit('a') },
        { name: 'octocat', state: 'ChangesRequested', commit: commit('b') },
      ],
      activity: [
        { _tag: 'Review', id: 'r', author: 'ayla', state: 'Approved', body: '', at: 30 },
        { _tag: 'Commit', id: commit('b'), author: 'nothingrotf', headline: 'fix', at: 10 },
      ],
    }),
  )

  expect(rows.map(({ name, outdated }) => [name, outdated])).toEqual([
    ['octocat', false],
    ['bruno', false],
    ['ayla', true],
    ['davi', false],
  ])
})
