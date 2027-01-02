import { Effect } from 'effect'

import { findPainter } from './thread-find-highlights.ts'
import { countMatches, selectMatch } from './thread-find-matches.ts'
import type { FindMatch } from './thread-find-matches.ts'
import { findRowRanges, isElement, readFindStart, rowSelector } from './thread-find-ranges.ts'
import type { RowRange } from './thread-find-ranges.ts'
import { findRevealer } from './thread-find-reveal.ts'
import { streamingRow } from './thread-find-state.ts'
import type { FindDocument } from './thread-find-text.ts'

const slice = 8

type FindRequest = {
  readonly query: string
  readonly navigation: string
  readonly steps: number
}

export type FindSource = {
  readonly rows: ReadonlyArray<string>
  readonly read: (index: number) => FindDocument
}

const searchableRow = (rows: ReadonlyArray<string>) => {
  const known = new Set(rows)

  return (row: string) =>
    known.has(row) ? row : rows.find((candidate) => !(Number(candidate) < Number(row)))
}

const savedMatch = (match: FindMatch | undefined, rows: ReadonlyArray<string>) => {
  const last = rows.at(-1)

  return match?.row === streamingRow && last !== undefined && last !== streamingRow
    ? { ...match, row: last }
    : match
}

export const trackFind = (timeline: HTMLElement, signal: AbortSignal) => {
  const painter = findPainter(timeline)
  const ranges = new Map<Element, ReadonlyArray<RowRange>>()
  let counts = new WeakMap<FindDocument['segments'], number>()
  let query = ''
  let navigation: string | undefined
  let steps = 0
  let active: FindMatch | undefined
  let frame = 0
  let stale = false

  const rangeOf = (match: FindMatch | undefined) => {
    if (match === undefined) {
      return undefined
    }

    for (const row of ranges.values()) {
      if (row[0]?.row === match.row) {
        return row[match.occurrence]?.range
      }
    }

    return undefined
  }

  const revealer = findRevealer(timeline, signal, rangeOf)

  const collect = () => {
    const mounted = new Set(timeline.querySelectorAll(rowSelector))

    for (const row of ranges.keys()) {
      if (!mounted.has(row)) {
        ranges.delete(row)
      }
    }

    for (const row of mounted) {
      if (!ranges.has(row)) {
        ranges.set(row, findRowRanges(row, query))
      }
    }

    stale = false
  }

  const paint = () => {
    if (stale) {
      collect()

      revealer.attempt()
    }

    painter.paint(ranges, rangeOf(active))
  }

  const schedule = () => {
    if (query !== '' && frame === 0) {
      frame = requestAnimationFrame(() => {
        frame = 0

        paint()
      })
    }
  }

  const changed = new MutationObserver((mutations) => {
    for (const { target } of mutations) {
      const element = isElement(target) ? target : target.parentElement
      const row = element?.closest(rowSelector)

      if (row) {
        ranges.delete(row)
      }
    }

    stale = true

    schedule()
  })

  const resized = new ResizeObserver(schedule)

  changed.observe(timeline, {
    subtree: true,
    childList: true,
    characterData: true,
    attributeFilter: ['hidden', 'data-wrap'],
  })

  resized.observe(timeline)

  timeline.addEventListener('scroll', schedule, { capture: true, passive: true, signal })

  signal.addEventListener('abort', () => {
    changed.disconnect()

    resized.disconnect()

    cancelAnimationFrame(frame)

    painter.clear()
  })

  const searchFor = (next: string) => {
    if (next !== query) {
      query = next

      counts = new WeakMap()

      ranges.clear()
    }

    active = undefined

    collect()

    painter.paint(ranges, undefined)
  }

  const counted = ({ segments }: FindDocument) => {
    const count = counts.get(segments) ?? countMatches({ segments }, query)

    counts.set(segments, count)

    return count
  }

  const countRows = ({ rows, read }: FindSource, current: () => boolean) =>
    Effect.gen(function* () {
      const found: Array<{ readonly row: string; readonly count: number }> = []
      let started = performance.now()

      for (const index of rows.keys()) {
        const document = read(index)

        found.push({ row: document.row, count: counted(document) })

        if (performance.now() - started > slice) {
          yield* Effect.yieldNow

          if (!current()) {
            return undefined
          }

          started = performance.now()
        }
      }

      return found
    })

  return (request: FindRequest, source: FindSource, current: () => boolean) =>
    Effect.gen(function* () {
      const moved = request.navigation !== navigation

      if (moved) {
        const start = readFindStart(timeline, request.query, searchableRow(source.rows))

        searchFor(request.query)

        navigation = request.navigation

        steps = 0

        active = start
      }

      const rows = yield* countRows(source, current)

      if (rows === undefined || query === '') {
        return undefined
      }

      const offset = request.steps - steps
      const selected = selectMatch(rows, savedMatch(active, source.rows), offset)

      steps = request.steps

      active = selected.match

      collect()

      painter.paint(ranges, rangeOf(active))

      if (moved || offset !== 0) {
        revealer.start(active)
      }

      return { total: selected.total, index: selected.index }
    })
}
