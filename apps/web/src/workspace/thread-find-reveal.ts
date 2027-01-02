import { revealTurnEvent } from './components/HistoryWindow.ts'
import { revealEntryEvent } from './components/RunFold.ts'
import type { FindMatch } from './thread-find-matches.ts'
import { bottomInset, hiddenAround, rangeElement, scrollSelector } from './thread-find-ranges.ts'
import { releaseFollow } from './timeline-follow.ts'
import { cancelTimelineGlide } from './timeline-glide.ts'

const viewMargin = 96
const sideMargin = 16
const sideScrollers = 'pre, .markdown-table'

type Placed = { readonly scroll: number; readonly top: number }

type Pending = {
  readonly match: FindMatch
  readonly opened: Set<Element>
  placed: Placed | undefined
}

const findRow = (timeline: HTMLElement, row: string) =>
  timeline.querySelector<HTMLElement>(`[data-entry="${row}"], [data-thread-find-row="${row}"]`)

const revealDelta = (
  rect: Pick<DOMRect, 'top' | 'bottom' | 'height'>,
  top: number,
  bottom: number,
) => {
  const margin = Math.min(viewMargin, Math.max(0, (bottom - top - rect.height) / 2))
  const above = rect.top - (top + margin)
  const below = rect.bottom - (bottom - margin)

  if (above < 0) {
    return above
  }

  return below > 0 ? Math.min(below, above) : 0
}

const scrollSideways = (range: Range) => {
  for (
    let scroller = rangeElement(range)?.closest(sideScrollers);
    scroller;
    scroller = scroller.parentElement?.closest(sideScrollers)
  ) {
    const rect = range.getBoundingClientRect()
    const box = scroller.getBoundingClientRect()

    if (rect.left < box.left) {
      scroller.scrollLeft += rect.left - box.left - sideMargin
    } else if (rect.right > box.right) {
      scroller.scrollLeft += rect.right - box.right + sideMargin
    }
  }
}

const scrollBody = (range: Range) => {
  const body = rangeElement(range)?.closest(scrollSelector)

  if (body) {
    const { top, bottom } = body.getBoundingClientRect()

    body.scrollTop += revealDelta(range.getBoundingClientRect(), top, bottom)
  }
}

const foldToggle = (row: Element, range: Range | undefined) => {
  if (range === undefined) {
    return row.querySelector<HTMLElement>('[data-thread-find-reveal="row"]')
  }

  return hiddenAround(range, row)?.parentElement?.querySelector<HTMLElement>(
    '[data-thread-find-reveal="block"]',
  )
}

export const findRevealer = (
  timeline: HTMLElement,
  signal: AbortSignal,
  rangeOf: (match: FindMatch) => Range | undefined,
) => {
  let pending: Pending | undefined
  let frame = 0

  const mount = (row: string) => {
    const entry = Number(row)

    if (Number.isInteger(entry)) {
      timeline.dispatchEvent(new CustomEvent(revealEntryEvent, { detail: entry }))

      timeline.dispatchEvent(new CustomEvent(revealTurnEvent, { detail: entry }))
    }
  }

  const scrollTo = (target: Pending, row: HTMLElement, range: Range | undefined) => {
    if (range !== undefined) {
      scrollSideways(range)

      scrollBody(range)
    }

    const shown = range ?? row
    const { top, bottom } = timeline.getBoundingClientRect()
    const rect = shown.getBoundingClientRect()
    const delta = revealDelta(rect, top, bottom - bottomInset(timeline))
    const { placed } = target

    if (
      Math.abs(delta) < 1 ||
      (placed?.scroll === timeline.scrollTop && Math.abs(placed.top - rect.top) < 1)
    ) {
      pending = undefined

      return
    }

    releaseFollow(timeline)

    cancelTimelineGlide(timeline)

    timeline.scrollTop += delta

    target.placed = { scroll: timeline.scrollTop, top: shown.getBoundingClientRect().top }

    frame = requestAnimationFrame(attempt)
  }

  const attempt = () => {
    cancelAnimationFrame(frame)

    if (pending === undefined) {
      return
    }

    const row = findRow(timeline, pending.match.row)

    if (row === null) {
      mount(pending.match.row)

      return
    }

    const range = rangeOf(pending.match)
    const toggle = foldToggle(row, range)

    if (toggle && !pending.opened.has(toggle)) {
      pending.opened.add(toggle)

      toggle.click()

      return
    }

    if (range === undefined || hiddenAround(range, row) === undefined) {
      scrollTo(pending, row, range)
    }
  }

  const cancel = () => {
    pending = undefined
  }

  for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    timeline.addEventListener(event, cancel, { passive: true, signal })
  }

  signal.addEventListener('abort', () => {
    cancel()

    cancelAnimationFrame(frame)
  })

  return {
    attempt,
    start: (match: FindMatch | undefined) => {
      pending = match && { match, opened: new Set(), placed: undefined }

      attempt()
    },
  }
}
