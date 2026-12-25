import { expect, test } from 'bun:test'

import { foldFinished } from './finished-fold.ts'

type Item = { readonly name: string; readonly finishedAt?: number }

const names = (items: ReadonlyArray<Item>, expanded = false, focused = '') => {
  const { shown, folded } = foldFinished(
    items,
    ({ finishedAt }) => finishedAt,
    expanded,
    ({ name }) => name === focused,
  )

  return [shown.map(({ name }) => name).join(' '), folded]
}

const four: ReadonlyArray<Item> = [
  { name: 'A' },
  { name: 'B' },
  { name: 'C4', finishedAt: 4 },
  { name: 'C3', finishedAt: 3 },
  { name: 'C2', finishedAt: 2 },
  { name: 'C1', finishedAt: 1 },
]

const five = four.map((item) => (item.name === 'B' ? { ...item, finishedAt: 5 } : item))

test('folds the two oldest finished items once a fifth one finishes', () => {
  expect(names(four)).toEqual(['A B C4 C3 C2 C1', 0])

  expect(names(five)).toEqual(['A B C4 C3', 2])

  expect(names(five, true)).toEqual(['A B C4 C3 C2 C1', 2])
})

test('keeps the focused item in view when a newer one folds it', () => {
  expect(names(five, false, 'C1')).toEqual(['A B C4 C3 C1', 1])
})
