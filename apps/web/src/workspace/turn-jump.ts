import { renderedTurnsEvent, revealTurnEvent } from './components/HistoryWindow.ts'
import { releaseFollow } from './timeline-follow.ts'
import { timelineGlide } from './timeline-glide.ts'
import { isNearTimelineEnd, turnScrollTarget } from './timeline-scroll.ts'

export const trackTurnJumps = (timeline: HTMLElement, signal: AbortSignal) => {
  let waiting: number | undefined

  const glide = timelineGlide(timeline, signal, () => {
    waiting = undefined
  })

  const start = () => {
    if (waiting === undefined) {
      return
    }

    const top = turnScrollTarget(timeline, waiting)

    if (top === undefined) {
      return
    }

    const { scrollHeight, clientHeight } = timeline

    if (!isNearTimelineEnd({ scrollHeight, clientHeight, scrollTop: top })) {
      releaseFollow(timeline)
    }

    const turn = waiting

    const behavior = glide.start(top, () => {
      const measured = turnScrollTarget(timeline, turn)

      if (measured !== undefined) {
        timeline.scrollTo({ top: measured, behavior: 'instant' })
      }
    })

    waiting = undefined

    timeline.scrollTo({ top, behavior })
  }

  timeline.addEventListener(renderedTurnsEvent, start, { signal })

  return (turn: number) => {
    glide.cancel()

    waiting = turn

    timeline.dispatchEvent(new CustomEvent(revealTurnEvent, { detail: turn }))

    start()
  }
}
