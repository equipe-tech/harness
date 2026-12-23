import { InputId, ThreadId } from '@harness/contracts/ids'
import { Cache, Effect, Schema, Stream } from 'effect'

import { renderedTurnsEvent, revealTurnEvent } from './components/HistoryWindow.ts'
import { TimelinePositions } from './services/TimelinePositions.ts'
import type { ReadingPosition } from './services/TimelinePositions.ts'
import { releaseFollowEvent } from './timeline-follow.ts'
import { cancelTimelineGlide, onTimelineNavigation } from './timeline-glide.ts'
import { isNearTimelineEnd, turnScrollTarget } from './timeline-scroll.ts'

export const TimelineSelection = Schema.Struct({
  id: ThreadId,
  turn: Schema.Natural,
  retained: Schema.optionalKey(Schema.Boolean),
  pending: Schema.optionalKey(InputId),
  input: Schema.optionalKey(InputId),
})

type Selection = typeof TimelineSelection.Type

const readingPosition = (timeline: HTMLElement): ReadingPosition | null | undefined => {
  if (isNearTimelineEnd(timeline)) {
    return null
  }

  const viewport = timeline.getBoundingClientRect()

  const visible = (row: HTMLElement) => {
    const box = row.getBoundingClientRect()

    return box.bottom > viewport.top && box.top < viewport.bottom
  }

  const page = [...timeline.querySelectorAll<HTMLElement>('[data-page]')].find(visible)
  const key = page?.dataset['page']

  if (!page || key === undefined) {
    return undefined
  }

  const entries = page.querySelectorAll<HTMLElement>(':scope > [data-entry]')
  const entry = [...entries].find(visible)

  return {
    page: key,
    entry: entry?.dataset['entry'],
    offset: (entry ?? page).getBoundingClientRect().top - viewport.top,
  }
}

const restoreReading = (timeline: HTMLElement, position: ReadingPosition) => {
  const selector =
    position.entry === undefined
      ? `[data-page="${position.page}"]`
      : `[data-page] > [data-entry="${position.entry}"]`

  const row = timeline.querySelector<HTMLElement>(selector)

  if (!row) {
    return false
  }

  timeline.scrollTop +=
    row.getBoundingClientRect().top - timeline.getBoundingClientRect().top - position.offset

  return true
}

const trackReading = (
  timeline: HTMLElement,
  initial: ReadingPosition | null,
  signal: AbortSignal,
) => {
  let reading = initial
  let waiting: ReadingPosition | null = null
  let whenVisible: (() => void) | undefined
  let jumping = false
  let unmounted = false

  const capture = () => {
    if (!waiting && !whenVisible && timeline.clientHeight > 0) {
      const current = readingPosition(timeline)

      unmounted = current === undefined

      if (current !== undefined) {
        reading = current
      }
    }
  }

  const rendered = () => {
    if (unmounted) {
      capture()
    }

    if (waiting && timeline.clientHeight > 0 && restoreReading(timeline, waiting)) {
      waiting = null
    }
  }

  onTimelineNavigation(timeline, signal, () => {
    whenVisible = undefined

    waiting = null
  })

  timeline.addEventListener(
    releaseFollowEvent,
    () => {
      jumping = true
    },
    { signal },
  )

  timeline.addEventListener(
    'scrollend',
    () => {
      jumping = false
    },
    { signal },
  )

  timeline.addEventListener(renderedTurnsEvent, rendered, { signal })

  timeline.addEventListener('scroll', capture, { passive: true, signal })

  const open = (retained = false) => {
    unmounted = false

    waiting = null

    if (timeline.clientHeight === 0) {
      whenVisible = () => open(retained)

      return
    }

    whenVisible = undefined

    if (reading) {
      if (restoreReading(timeline, reading)) {
        return
      }

      waiting = reading

      if (
        !timeline.dispatchEvent(
          new CustomEvent(revealTurnEvent, {
            detail: reading.entry ?? Number(reading.page),
            cancelable: true,
          }),
        )
      ) {
        return
      }

      if (retained) {
        return
      }

      waiting = null
    }

    timeline.scrollTop = timeline.scrollHeight

    reading = null
  }

  if (typeof ResizeObserver !== 'undefined') {
    const resizes = new ResizeObserver(() => {
      if (whenVisible) {
        whenVisible()
      } else {
        capture()
      }
    })

    const content = timeline.querySelector(':scope > .timeline-content')

    resizes.observe(timeline)

    if (content) {
      resizes.observe(content)
    }

    signal.addEventListener('abort', () => resizes.disconnect(), { once: true })
  }

  const reconcile = () => {
    if (!jumping) {
      open()
    }
  }

  return { open, reconcile, capture, position: () => reading }
}

export const trackTimelinePosition = Effect.fnUntraced(function* (
  timeline: HTMLElement,
  initial: Selection,
  changes: Stream.Stream<Selection>,
) {
  if (!('querySelector' in timeline)) {
    return
  }

  const positions = yield* TimelinePositions
  const saved = yield* Cache.get(positions, initial.id)
  const controller = new AbortController()
  const reader = trackReading(timeline, saved, controller.signal)

  yield* Effect.addFinalizer(() => {
    controller.abort()

    return Cache.set(positions, initial.id, reader.position())
  })

  let previous: Selection | undefined

  yield* Stream.runForEach(changes, (current) =>
    Effect.sync(() => {
      const last = previous

      previous = current

      if (last === undefined) {
        reader.open(current.retained)

        return
      }

      if (last.retained && !current.retained) {
        reader.reconcile()

        return
      }

      if (current.pending && current.pending !== last.pending) {
        cancelTimelineGlide(timeline)
      }

      if (current.turn === last.turn) {
        return
      }

      cancelTimelineGlide(timeline)

      if (current.input !== undefined && current.input !== last.pending) {
        reader.open()

        return
      }

      timeline.scrollTo({
        top: turnScrollTarget(timeline, current.turn) ?? timeline.scrollHeight,
        behavior: 'instant',
      })

      reader.capture()
    }),
  )
})
