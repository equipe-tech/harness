import { expect, test } from 'bun:test'

import { match } from './pull-request-match.test-utils.ts'
import { rankedPullRequests } from './pull-request-ranking.ts'

const ranked = (...input: Parameters<typeof rankedPullRequests>) =>
  rankedPullRequests(...input).map(({ name, number }) => `${name}#${number}`)

test('ranks the exact number above newer substring matches, also when zero-padded', () => {
  const found = [
    match(1234, { updatedAt: 3 }),
    match(123, { updatedAt: 1 }),
    match(1230, { updatedAt: 2 }),
  ]

  expect(ranked(found, [], '123')).toEqual(['widgets#123', 'widgets#1234', 'widgets#1230'])
  expect(ranked(found, [], '0123')).toEqual(['widgets#123'])
})

test('offers a linked pull request of another repository above the one of the project', () => {
  expect(ranked([match(4, { updatedAt: 9 })], [match(4, { name: 'other' })], '4')).toEqual([
    'other#4',
    'widgets#4',
  ])
})

test('puts linked pull requests ahead of a text search, before and after it returns', () => {
  const linked = [
    match(7, { title: 'Fix login' }),
    match(8, { title: 'Fix CI' }),
    match(42, { title: 'Parser', base: 'prefix-2026' }),
    match(50),
  ]

  expect(ranked([], linked, 'fix')).toEqual(['widgets#7', 'widgets#8', 'widgets#42'])

  expect(ranked([match(9), match(50)], linked, 'fix')).toEqual([
    'widgets#7',
    'widgets#8',
    'widgets#42',
    'widgets#50',
    'widgets#9',
  ])
})

test('ranks a title above a branch, an author and a mention in the body, without accents', () => {
  const found = [
    match(1, { updatedAt: 9 }),
    match(2, { author: 'cotacao', updatedAt: 8 }),
    match(3, { branch: 'feat/cotacao', updatedAt: 7 }),
    match(4, { title: 'Salva a cotação', updatedAt: 1 }),
  ]

  expect(ranked(found, [], 'cotacao')).toEqual(['widgets#4', 'widgets#3', 'widgets#2', 'widgets#1'])
})

test('shows the newest twelve', () => {
  const found = Array.from({ length: 20 }, (_, index) => match(index + 1, { updatedAt: index }))

  expect(ranked(found, [], '')).toHaveLength(12)
  expect(ranked(found, [], '')[0]).toBe('widgets#20')
})
