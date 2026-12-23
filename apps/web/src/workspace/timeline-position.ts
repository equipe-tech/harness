import { InputId, ThreadId } from '@harness/contracts/ids'
import { Cache, Effect, Schema, Stream } from 'effect'

import { renderedTurnsEvent, revealTurnEvent } from './components/HistoryWindow.ts'
import { RunFoldStates } from './components/RunFold.ts'
import { keepReadingPlace } from './reading-place.ts'
import { TimelinePositions } from './services/TimelinePositions.ts'
import type { ReadingPosition } from './services/TimelinePositions.ts'
import {
  cancelTimelineGlide,
  isTimelineNavigating,
  onTimelineNavigation,
} from './timeline-glide.ts'
import { isNearTimelineEnd, turnScrollTarget } from './timeline-scroll.ts'

export const TimelineSelection = Schema.Struct({
  id: ThreadId,
  turn: Schema.Natural,
  folds: Schema.optionalKey(RunFoldStates),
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
            detail: reading.entry === undefined ? reading.page : Number(reading.entry),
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
    if (!isTimelineNavigating(timeline)) {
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

  const keepPlace =
    typeof ResizeObserver === 'undefined'
      ? undefined
      : keepReadingPlace(timeline, controller.signal, {
          reveal: revealTurnEvent,
          rendered: renderedTurnsEvent,
        })

  yield* Effect.addFinalizer(() => {
    controller.abort()

    return Cache.set(positions, initial.id, reader.position())
  })

  const select = (current: Selection, last: Selection | undefined) => {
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
  }

  let previous: Selection | undefined

  yield* Stream.runForEach(changes, (current) =>
    Effect.sync(() => {
      const last = previous

      previous = current

      keepPlace?.(
        current.folds ?? [],
        last?.turn === current.turn &&
          last.retained === current.retained &&
          last.pending === current.pending,
      )

      select(current, last)
    }),
  )
})
