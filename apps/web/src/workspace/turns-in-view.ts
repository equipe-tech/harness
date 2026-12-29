import { renderedTurnsEvent } from './components/HistoryWindow.ts'

const readingLine = 1 / 3

export const contentPadding = (timeline: HTMLElement) => {
  const content = timeline.querySelector(':scope > .timeline-content')

  if (content === null) {
    return { start: 0, end: 0 }
  }

  const { paddingTop, paddingBottom } = getComputedStyle(content)

  return { start: Number.parseFloat(paddingTop) || 0, end: Number.parseFloat(paddingBottom) || 0 }
}

export const turnsInView = (timeline: HTMLElement) => {
  const { top } = timeline.getBoundingClientRect()
  const { start, end } = contentPadding(timeline)

  const turns = [...timeline.querySelectorAll<HTMLElement>('[data-turn], [data-continued]')].map(
    (node) => ({
      turn: Number(node.dataset['turn'] ?? node.dataset['continued']),
      top: node.getBoundingClientRect().top - top,
      bottom: node.getBoundingClientRect().bottom - top,
    }),
  )

  const [earliest] = turns

  if (earliest === undefined) {
    return undefined
  }

  const line = timeline.clientHeight * readingLine
  const active = (turns.findLast((turn) => turn.top <= line) ?? earliest).turn

  const visible = turns.filter(
    (turn) => turn.bottom > start && turn.top < timeline.clientHeight - end,
  )

  return {
    active,
    first: visible[0]?.turn ?? active,
    last: visible.at(-1)?.turn ?? active,
  }
}

export const watchTurns = (timeline: HTMLElement, signal: AbortSignal, report: () => void) => {
  let frame: number | undefined

  const schedule = () => {
    frame ??= requestAnimationFrame(() => {
      frame = undefined

      report()
    })
  }

  timeline.addEventListener('scroll', schedule, { passive: true, signal })

  timeline.addEventListener(renderedTurnsEvent, schedule, { signal })

  const content = timeline.querySelector(':scope > .timeline-content')
  const resizes = new ResizeObserver(schedule)

  resizes.observe(timeline)

  if (content !== null) {
    resizes.observe(content, { box: 'border-box' })
  }

  signal.addEventListener('abort', () => {
    if (frame !== undefined) {
      cancelAnimationFrame(frame)
    }

    resizes.disconnect()
  })

  return schedule
}
