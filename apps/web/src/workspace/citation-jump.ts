import type { AssistantCitation } from '@harness/contracts/assistant-citation'

import { pulseCitation } from './citation-pulse.ts'
import { citedRange, replyIn } from './citation-selection.ts'
import { renderedTurnsEvent, revealTurnEvent } from './components/HistoryWindow.ts'
import { releaseFollow } from './timeline-follow.ts'
import { isTimelineNavigating, onTimelineNavigation, timelineGlide } from './timeline-glide.ts'

const readingInset = 120

const editable = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

const citedTop = (timeline: HTMLElement, place: Element | Range) =>
  Math.max(
    0,
    timeline.scrollTop +
      place.getBoundingClientRect().top -
      timeline.getBoundingClientRect().top -
      Math.min(readingInset, timeline.clientHeight / 3),
  )

const focusSource = (source: HTMLElement) => {
  if (source.ownerDocument.activeElement?.matches(editable) !== true) {
    source.tabIndex = -1

    source.focus({ preventScroll: true })
  }
}

type Waiting = { readonly citation: AssistantCitation; readonly arrived: (found: boolean) => void }

export const trackCitationJumps = (timeline: HTMLElement, signal: AbortSignal) => {
  let waiting: Waiting | undefined
  let landing: (() => void) | undefined
  let pulse: AbortController | undefined

  const interrupted = () => {
    const left = waiting

    waiting = undefined

    landing = undefined

    left?.arrived(true)
  }

  const glide = timelineGlide(timeline, signal, interrupted)

  const stop = () => {
    interrupted()

    pulse?.abort()

    pulse = undefined
  }

  const land = () => {
    const landed = landing

    landing = undefined

    landed?.()
  }

  const start = () => {
    const source = waiting && replyIn(timeline, waiting.citation.reply)

    if (waiting === undefined || source === undefined || timeline.clientHeight === 0) {
      return
    }

    const { citation, arrived } = waiting
    const placed = () => citedTop(timeline, citedRange(source, citation) ?? source)

    waiting = undefined

    releaseFollow(timeline)

    const behavior = glide.start(placed(), () =>
      timeline.scrollTo({ top: placed(), behavior: 'instant' }),
    )

    landing = () => {
      pulse = new AbortController()

      focusSource(source)

      pulseCitation(source, citation, pulse.signal)
    }

    timeline.scrollTo({ top: placed(), behavior })

    arrived(citedRange(source, citation) !== null)

    if (!isTimelineNavigating(timeline)) {
      land()

      requestAnimationFrame(() => {
        if (!signal.aborted && behavior === 'instant') {
          timeline.scrollTo({ top: placed(), behavior })
        }
      })
    }
  }

  timeline.addEventListener(renderedTurnsEvent, start, { signal })

  timeline.addEventListener('scrollend', land, { signal })

  onTimelineNavigation(timeline, signal, interrupted)

  timeline.ownerDocument.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && pulse) {
        stop()
      }
    },
    { signal },
  )

  signal.addEventListener('abort', () => pulse?.abort())

  return (citation: AssistantCitation, arrived: Waiting['arrived']) => {
    glide.cancel()

    stop()

    waiting = { citation, arrived }

    timeline.dispatchEvent(new CustomEvent(revealTurnEvent, { detail: citation.reply }))

    start()
  }
}
