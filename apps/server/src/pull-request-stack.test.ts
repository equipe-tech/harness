import { expect, test } from 'bun:test'

import { inferredChain, nativeChain } from './pull-request-stack.ts'

const entry = (position: number, number: number) => ({ position, number })

const named = (number: number) => `#${number}`

test('orders the layers of a native stack by position', () => {
  const stack = { size: 3, entries: [entry(3, 30), entry(1, 10), entry(2, 20)] }

  expect(nativeChain(20, stack, named)).toEqual({ layers: ['#10', '#20', '#30'], position: 2 })
})

test.each([
  ['an entry is missing', { size: 3, entries: [entry(1, 10), entry(2, 20)] }],
  ['positions have a gap', { size: 2, entries: [entry(1, 10), entry(3, 20)] }],
  ['a number repeats', { size: 2, entries: [entry(1, 20), entry(2, 20)] }],
  ['the pull request is absent', { size: 1, entries: [entry(1, 10)] }],
])('rejects a native stack when %s', (_, stack) => {
  expect(nativeChain(20, stack, named)).toBeNull()
})

type Link = { readonly number: number; readonly headRefName: string; readonly baseRefName: string }

const link = (number: number, base: string): Link => ({
  number,
  headRefName: `feat/${number}`,
  baseRefName: base,
})

const open = (links: ReadonlyArray<Link>) => ({
  withHead: (branch: string) => links.filter(({ headRefName }) => headRefName === branch),
  withBase: (branch: string) => links.filter(({ baseRefName }) => baseRefName === branch),
})

test('does not guess which parent a branch with two pull requests belongs to', () => {
  const current = link(2, 'feat/1')
  const parents = [link(1, 'main'), { ...link(1, 'next'), number: 9 }]

  expect(inferredChain(current, open(parents), 'main').chain).toBeNull()
})

test('names the branches that it still has to read', () => {
  const unread = { withHead: () => undefined, withBase: () => undefined }

  expect(inferredChain(link(2, 'feat/1'), unread, 'main')).toEqual({
    chain: null,
    missingHeads: ['feat/1'],
    missingBases: ['feat/2'],
  })
})

test('stops after twenty five layers in one direction', () => {
  const links = Array.from({ length: 40 }, (_, index) =>
    link(index + 1, index === 0 ? 'main' : `feat/${index}`),
  )

  const { chain } = inferredChain(link(1, 'main'), open(links), 'main')

  expect(chain?.layers.map(({ number }) => number)).toEqual([
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
  ])
})
