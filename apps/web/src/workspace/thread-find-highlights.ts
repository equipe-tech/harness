import { Function } from 'effect'

import { splitRange } from './thread-find-ranges.ts'
import type { RowRange } from './thread-find-ranges.ts'

type Zone = { readonly top: number; readonly bottom: number }

const partsOf = Function.memoize(splitRange)

const byBox = (matches: ReadonlyArray<RowRange>) => {
  const groups: Array<{ readonly box: Element; readonly ranges: Array<Range> }> = []

  for (const { box, range } of matches) {
    const last = groups.at(-1)

    if (last?.box === box) {
      last.ranges.push(range)
    } else {
      groups.push({ box, ranges: [range] })
    }
  }

  return groups
}

const firstBelow = (ranges: ReadonlyArray<Range>, top: number) => {
  let low = 0
  let high = ranges.length

  while (low < high) {
    const middle = Math.floor((low + high) / 2)

    if ((ranges[middle]?.getBoundingClientRect().bottom ?? top) >= top) {
      high = middle
    } else {
      low = middle + 1
    }
  }

  return low
}

const rangesInZone = (matches: ReadonlyArray<RowRange>, { top, bottom }: Zone) =>
  byBox(matches).flatMap(({ box, ranges }) => {
    const rect = box.getBoundingClientRect()

    if (rect.height === 0 || rect.bottom < top || rect.top > bottom) {
      return []
    }

    const from = firstBelow(ranges, top)

    const past = ranges.findIndex(
      (range, index) => index >= from && range.getBoundingClientRect().top > bottom,
    )

    return ranges.slice(from, past < 0 ? undefined : past)
  })

const registered = (name: string, priority: number) => {
  if (typeof Highlight !== 'function' || !('highlights' in CSS)) {
    return { replace: () => undefined, remove: () => undefined }
  }

  const highlight = new Highlight()
  let shown = new Set<Range>()

  highlight.priority = priority

  CSS.highlights.set(name, highlight)

  return {
    replace: (ranges: ReadonlyArray<Range>) => {
      const next = new Set(ranges)

      for (const range of shown.difference(next)) {
        highlight.delete(range)
      }

      for (const range of next.difference(shown)) {
        highlight.add(range)
      }

      shown = next
    },
    remove: () => {
      if (CSS.highlights.get(name) === highlight) {
        CSS.highlights.delete(name)
      }
    },
  }
}

const markedAttribute = 'data-thread-find-match'

export const findPainter = (timeline: HTMLElement) => {
  const matches = registered('thread-find', 1)
  const active = registered('thread-find-active', 2)
  let marked = new Map<Element, string>()

  const mark = (next: Map<Element, string>) => {
    for (const element of marked.keys()) {
      if (!next.has(element)) {
        element.removeAttribute(markedAttribute)
      }
    }

    for (const [element, state] of next) {
      element.setAttribute(markedAttribute, state)
    }

    marked = next
  }

  return {
    paint: (rows: ReadonlyMap<Element, ReadonlyArray<RowRange>>, selected: Range | undefined) => {
      const { top, bottom, height } = timeline.getBoundingClientRect()
      const zone = { top: top - height, bottom: bottom + height }

      const shown = [...rows].flatMap(([row, ranges]) => {
        const rect = row.getBoundingClientRect()

        return rect.bottom < zone.top || rect.top > zone.bottom ? [] : rangesInZone(ranges, zone)
      })

      const others = shown.flatMap((range) => (range === selected ? [] : [partsOf(range)]))
      const current = selected === undefined ? undefined : partsOf(selected)

      matches.replace(others.flatMap(({ text }) => text))

      active.replace(current?.text ?? [])

      mark(
        new Map([
          ...others.flatMap(({ atoms }) => atoms.map((atom) => [atom, 'match'] as const)),
          ...(current?.atoms ?? []).map((atom) => [atom, 'active'] as const),
        ]),
      )
    },
    clear: () => {
      matches.remove()

      active.remove()

      mark(new Map())
    },
  }
}
