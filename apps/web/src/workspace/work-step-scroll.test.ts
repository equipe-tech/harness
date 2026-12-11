import { expect, test } from 'bun:test'

import { followWorkSteps } from './work-step-scroll.ts'

class StepList extends EventTarget {
  readonly clientHeight = 100
  readonly rows = [80, 80]
  scrollTop = 60

  get scrollHeight() {
    return this.rows.reduce((height, row) => height + row, 0)
  }
}

const watchList = (scrollTop: number) => {
  const list = new StepList()
  const updates = new EventTarget()

  list.scrollTop = scrollTop

  followWorkSteps(list, (changed) => {
    updates.addEventListener('change', changed)

    return () => updates.removeEventListener('change', changed)
  })

  return { list, changed: () => updates.dispatchEvent(new Event('change')) }
}

test('follows an append at the bottom but leaves a reader who scrolls up in place', () => {
  const { list, changed } = watchList(60)

  list.rows.push(40)

  changed()

  expect(list.scrollTop).toBe(100)

  list.scrollTop = 90

  list.dispatchEvent(new Event('scroll'))

  list.rows.push(20)

  changed()

  expect(list.scrollTop).toBe(90)
})

test('follows two rows replacing the old tail after the reader returns to the bottom', () => {
  const { list, changed } = watchList(40)

  list.rows.splice(-1, 1, 60, 50)

  changed()

  expect(list.scrollTop).toBe(40)

  list.scrollTop = 90

  list.dispatchEvent(new Event('scroll'))

  list.rows.splice(-1, 1, 30, 60)

  changed()

  expect(list.scrollTop).toBe(130)
})

test('does not follow an append when the previous tail shrinks into view in the same update', () => {
  const { list, changed } = watchList(50)

  list.rows[1] = 60

  list.rows.push(40)

  changed()

  expect(list.scrollTop).toBe(50)
})
