import { expect, test } from 'bun:test'

import { listedStatus } from './pull-request-stack-view.ts'
import { layer, linked } from './pull-request.test-utils.ts'

const statuses = (below: Parameters<typeof layer>[1], top: Parameters<typeof layer>[1] = {}) => {
  const layers = [layer(1, below), layer(2, top)] as const
  const stack = { source: 'Native' as const, base: 'main', position: 2, layers }

  const { pullRequest } = linked({ ...top, number: 2, stack })

  return layers.map((entry) => listedStatus(undefined, entry, pullRequest).text)
}

test('names the layer that blocks a ready one and keeps the trouble of its own', () => {
  expect(statuses({})).toEqual(['Ready', 'Ready'])

  expect(statuses({ checks: 'Failing' })).toEqual(['Checks failing', 'Blocked by #1'])

  expect(statuses({ checks: 'Failing' }, { merge: 'Conflict' })).toEqual([
    'Checks failing',
    'Conflicts',
  ])
})
