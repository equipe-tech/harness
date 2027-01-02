import { renderedTurnsEvent, revealTurnEvent } from './components/HistoryWindow.ts'
import { messageMatchRange } from './message-match-range.ts'
import { releaseFollow } from './timeline-follow.ts'
import { cancelTimelineGlide } from './timeline-glide.ts'
import { contentPadding } from './turns-in-view.ts'

const highlightName = 'message-match'
const readingLine = 1 / 3
const steadyFrames = 3

type Target = { readonly row: number; readonly query: string }

type Pending = {
  readonly target: Target
  readonly opened: Set<Element>
  steady: number
}

const scrollDistance = (timeline: HTMLElement, row: HTMLElement, range: Range | undefined) => {
  const { start, end } = contentPadding(timeline)
  const top = timeline.getBoundingClientRect().top + start
  const visible = timeline.clientHeight - start - end
  const rowTop = row.getBoundingClientRect().top
  const match = range?.getBoundingClientRect() ?? row.getBoundingClientRect()
  const fits = match.bottom - rowTop < visible * (1 - readingLine)

  return fits ? rowTop - top : match.top - top - visible * readingLine
}

const clear = () => CSS.highlights?.delete(highlightName)

export const messageRevealer = (
  timeline: HTMLElement,
  signal: AbortSignal,
  report: { readonly missing: () => void; readonly shown: () => void },
) => {
  let pending: Pending | undefined
  let frame = 0

  const finish = () => {
    if (pending !== undefined) {
      pending = undefined

      report.shown()
    }
  }

  const place = (current: Pending, row: HTMLElement) => {
    const range = messageMatchRange(row, current.target.query)
    const fold = row.querySelector<HTMLElement>('.prompt-fold[aria-expanded="false"]')

    if (range === undefined && fold !== null && !current.opened.has(fold)) {
      current.opened.add(fold)

      fold.click()
    }

    if (range !== undefined) {
      CSS.highlights?.set(highlightName, new Highlight(range))
    }

    cancelTimelineGlide(timeline)

    releaseFollow(timeline)

    const from = timeline.scrollTop

    timeline.scrollTop += scrollDistance(timeline, row, range)

    current.steady = Math.abs(timeline.scrollTop - from) < 1 ? current.steady + 1 : 0

    if (current.steady === steadyFrames) {
      finish()
    } else {
      schedule()
    }
  }

  const attempt = () => {
    if (pending === undefined || timeline.clientHeight === 0) {
      return
    }

    const { row } = pending.target
    const node = timeline.querySelector<HTMLElement>(`[data-entry="${row}"]`)

    if (node === null) {
      report.missing()

      timeline.dispatchEvent(new CustomEvent(revealTurnEvent, { detail: row }))
    } else {
      place(pending, node)
    }
  }

  const schedule = () => {
    cancelAnimationFrame(frame)

    frame = requestAnimationFrame(attempt)
  }

  const interrupt = () => {
    finish()

    clear()
  }

  const resizes = new ResizeObserver(schedule)
  const content = timeline.querySelector(':scope > .timeline-content')

  resizes.observe(timeline)

  if (content !== null) {
    resizes.observe(content)
  }

  timeline.addEventListener(renderedTurnsEvent, schedule, { signal })

  for (const event of ['pointerdown', 'keydown']) {
    timeline.parentElement?.addEventListener(event, interrupt, { passive: true, signal })
  }

  for (const event of ['wheel', 'touchstart']) {
    timeline.parentElement?.addEventListener(event, finish, { passive: true, signal })
  }

  signal.addEventListener('abort', () => {
    cancelAnimationFrame(frame)

    resizes.disconnect()

    clear()
  })

  return {
    schedule,
    start: (target: Target) => {
      clear()

      pending = { target, opened: new Set(), steady: 0 }

      schedule()
    },
  }
}
