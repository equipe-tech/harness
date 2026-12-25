import { expect, test } from 'bun:test'

import { groupedPullRequests } from './pull-request-list.ts'
import { layer, linked } from './pull-request.test-utils.ts'

const chain = (first: number, ...rest: ReadonlyArray<number>) => ({
  source: 'Inferred' as const,
  base: 'main',
  position: rest.length + 1,
  layers: [layer(first), ...rest.map((number) => layer(number))] as const,
})

test('lists a layer that two stacks share once and keeps the layers of its own', () => {
  const { stacks, single, count } = groupedPullRequests([
    linked({ number: 2, stack: chain(1, 2) }, { current: false }),
    linked({ number: 3, stack: chain(1, 3) }, { current: false }),
    linked({ number: 1 }),
  ])

  expect(stacks.map(({ layers, base }) => [layers.map(({ number }) => number), base])).toEqual([
    [[1, 2], 'main'],
    [[3], 'feat/layer-1'],
  ])

  expect(single).toEqual([])

  expect(count).toBe(3)
})
