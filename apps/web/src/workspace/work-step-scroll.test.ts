import { expect, test } from 'bun:test'

import { followWorkSteps } from './work-step-scroll.ts'

class StepRow {
  constructor(
    readonly list: StepList,
    public height: number,
  ) {}

  get isConnected() {
    return this.list.rows.includes(this)
  }

  getBoundingClientRect() {
    if (!this.isConnected) {
      return { top: 0, bottom: 0 }
    }

    const above = this.list.rows.slice(0, this.list.rows.indexOf(this))
    const top = above.reduce((height, row) => height + row.height, 0) - this.list.scrollTop

    return { top, bottom: top + this.height }
  }
}

class StepList extends EventTarget {
  clientHeight = 100
  readonly rows = [new StepRow(this, 80), new StepRow(this, 80)]
  scrollTop = 60

  get scrollHeight() {
    return this.rows.reduce((height, row) => height + row.height, 0)
  }

  get children() {
    return this.rows
  }

  getBoundingClientRect() {
    return { top: 0 }
  }

  append(height: number) {
    this.rows.push(new StepRow(this, height))
  }

  resizeTail(height: number) {
    const tail = this.rows.at(-1)

    if (tail !== undefined) {
      tail.height = height
    }
  }

  clamp() {
    this.scrollTop = Math.min(this.scrollTop, this.scrollHeight - this.clientHeight)
  }

  replaceTail(...heights: ReadonlyArray<number>) {
    this.rows.splice(-1, 1, ...heights.map((height) => new StepRow(this, height)))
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

  list.append(40)

  changed()

  expect(list.scrollTop).toBe(100)

  list.scrollTop = 90

  list.dispatchEvent(new Event('scroll'))

  list.append(20)

  changed()

  expect(list.scrollTop).toBe(90)
})

test('leaves a reader in place when rows change before the scroll event arrives', () => {
  const { list, changed } = watchList(60)

  list.scrollTop = 30

  list.replaceTail(80, 40)

  changed()

  expect(list.scrollTop).toBe(30)
})

test.each([
  {
    name: 'the last row grows',
    change: (list: StepList) => {
      list.resizeTail(100)
    },
    end: 120,
  },
  {
    name: 'the last row shrinks',
    change: (list: StepList) => {
      list.resizeTail(50)
    },
    end: 70,
  },
  {
    name: 'the list grows taller',
    change: (list: StepList) => {
      list.clientHeight = 120
    },
    end: 80,
  },
])('keeps following when $name before a new step arrives', ({ change, end }) => {
  const { list, changed } = watchList(60)

  change(list)

  list.clamp()

  list.append(40)

  changed()

  expect(list.scrollTop).toBe(end)
})

test('follows two rows replacing the old tail after the reader returns to the bottom', () => {
  const { list, changed } = watchList(40)

  list.replaceTail(60, 50)

  changed()

  expect(list.scrollTop).toBe(40)

  list.scrollTop = 90

  list.dispatchEvent(new Event('scroll'))

  list.replaceTail(30, 60)

  changed()

  expect(list.scrollTop).toBe(130)
})
