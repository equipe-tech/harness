import { expect, test } from 'bun:test'

import { reviewerRows } from './pull-request-reviewers.ts'
import { linked, pullRequestDetail } from './pull-request.test-utils.ts'

const review = (author: string, state: 'Approved' | 'ChangesRequested', at: number) => ({
  _tag: 'Review' as const,
  id: `${author}-${at}`,
  author,
  state,
  body: '',
  at,
})

test('marks a review as outdated when a commit came after it and lists blockers first', () => {
  const rows = reviewerRows(
    pullRequestDetail(linked(), {
      reviewers: [
        { name: 'davi', state: 'Requested' },
        { name: 'ayla', state: 'Approved' },
        { name: 'octocat', state: 'ChangesRequested' },
      ],
      activity: [
        review('ayla', 'Approved', 10),
        { _tag: 'Commit', id: 'c', author: 'nothingrotf', headline: 'fix', at: 20 },
        review('octocat', 'ChangesRequested', 30),
      ],
    }),
  )

  expect(rows.map(({ name, outdated }) => [name, outdated])).toEqual([
    ['octocat', false],
    ['ayla', true],
    ['davi', false],
  ])
})
