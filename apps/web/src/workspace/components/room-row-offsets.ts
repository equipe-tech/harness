import { Virtualizer } from 'effect/ui'

type Rows = { readonly keys: ReadonlyArray<string>; readonly prefix: number }

const overscan = 6
const estimate = 72

const retainedCount = (previous: Rows, next: Rows) => {
  if (previous.keys === next.keys) {
    return next.keys.length
  }

  const count = Math.min(previous.prefix, next.prefix)

  return previous.keys[0] === next.keys[0] && previous.keys[count - 1] === next.keys[count - 1]
    ? count
    : 0
}

const itemAt = (offsets: ReadonlyArray<number>, top: number) => {
  let low = 0
  let high = offsets.length - 2

  while (low < high) {
    const middle = Math.ceil((low + high) / 2)

    if ((offsets[middle] ?? 0) <= top) {
      low = middle
    } else {
      high = middle - 1
    }
  }

  return low
}

const visibleItems = (length: number, first: number, last: number, focus: number) => {
  const start = Math.max(0, first - overscan)
  const end = Math.min(length, last + overscan + 1)
  const items = Array.from({ length: end - start }, (_, slot) => start + slot)

  if (focus < 0 || (focus > start && focus < end - 1)) {
    return items
  }

  for (let index = Math.max(0, focus - 1); index < Math.min(length, focus + 2); index++) {
    if (index < start || index >= end) {
      items.push(index)
    }
  }

  return items.sort((a, b) => a - b)
}

const trim = (heights: Map<string, number>, keys: ReadonlyArray<string>) => {
  if (heights.size > keys.length * 2 + 64) {
    const live = new Set(keys)

    for (const key of heights.keys()) {
      if (!live.has(key)) {
        heights.delete(key)
      }
    }
  }
}

export const roomRowOffsets = () => {
  const heights = new Map<string, number>()
  const offsets = [0]
  let width = 0
  let current: Rows = { keys: [], prefix: 0 }

  const offsetOf = (index: number) => offsets[index] ?? 0

  const measure = (
    next: Rows,
    across: number,
    rows: ReadonlyArray<{ readonly index: number; readonly node: HTMLElement }>,
  ) => {
    const { keys } = next
    let start = retainedCount(current, next)

    current = next

    if (width !== across) {
      width = across

      heights.clear()

      start = 0
    }

    trim(heights, keys)

    for (const { index, node } of rows) {
      const key = keys[index]
      const height = node.getBoundingClientRect().height

      if (key && !Virtualizer.same(height, heights.get(key) ?? -1)) {
        heights.set(key, height)

        start = Math.min(start, index)
      }
    }

    offsets.length = start + 1

    for (const key of keys.slice(start)) {
      offsets.push(offsetOf(offsets.length - 1) + (heights.get(key) ?? estimate))
    }

    return { offsetOf, total: offsetOf(keys.length) }
  }

  const range = (top: number, height: number, focus: number) => {
    const first = itemAt(offsets, top)
    const last = itemAt(offsets, top + height - 1)
    const items = visibleItems(current.keys.length, first, last, focus)

    return { first, items, offset: top - offsetOf(first) }
  }

  return { measure, range }
}
