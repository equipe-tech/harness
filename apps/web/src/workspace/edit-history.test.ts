import { expect, test } from 'bun:test'

import { emptyHistory, recorded, redone, undone } from './edit-history.ts'
import type { EditHistory } from './edit-history.ts'

test('undoes a burst of typing as one step and a pause as another', () => {
  const typed: ReadonlyArray<readonly [string, number]> = [
    ['', 0],
    ['a', 300],
    ['ab', 600],
    ['abc', 2000],
  ]

  const history = typed.reduce<EditHistory<string>>(
    (current, [before, typedAt]) => recorded(current, before, { typedAt }),
    emptyHistory,
  )

  expect(undone(history, 'abcd')?.state).toBe('abc')
  expect(undone(undone(history, 'abcd')!.history, 'abc')?.state).toBe('')
})

test('keeps each other edit as its own step and drops the redo after a new edit', () => {
  const history = recorded(recorded(emptyHistory, 'one', 'Other'), 'two', 'Other')
  const back = undone(history, 'three')!

  expect(back.state).toBe('two')
  expect(redone(back.history, back.state)?.state).toBe('three')
  expect(redone(recorded(back.history, 'two', 'Other'), 'four')).toBeUndefined()
})
