import { followsTimeline, isNearTimelineEnd, keepsLatestPrompt } from './timeline-scroll.ts'

export type FollowChange = 'Paused' | 'Resumed' | 'Missed'

export const releaseFollowEvent = 'harness:release-follow'

export const releaseFollow = (timeline: EventTarget) => {
  timeline.dispatchEvent(new Event(releaseFollowEvent))
}

type TimelineViewport = {
  scrollTop: number
  readonly scrollHeight: number
  readonly clientHeight: number
  readonly scrollTo: (options: ScrollToOptions) => void
}

type LatestTurn = {
  readonly turn: () => string | undefined
  readonly top: () => number
}

type Follow = {
  measured: boolean
  following: boolean
  held: boolean
  missed: boolean
  top: number
  turn: string | undefined
}

export const followTimeline = (
  timeline: TimelineViewport,
  latest: LatestTurn,
  report: (change: FollowChange) => void,
) => {
  const follow: Follow = {
    measured: false,
    following: true,
    held: false,
    missed: false,
    top: 0,
    turn: undefined,
  }

  const settle = (following: boolean) => {
    follow.top = timeline.scrollTop

    if (follow.following !== following) {
      follow.following = following
      follow.missed = false

      report(following ? 'Resumed' : 'Paused')
    }
  }

  const grew = () => {
    if (!follow.following) {
      if (!follow.held && isNearTimelineEnd(timeline)) {
        settle(true)
      }

      return
    }

    if (!keepsLatestPrompt(timeline, latest.top())) {
      timeline.scrollTop = timeline.scrollHeight
    } else if (!isNearTimelineEnd(timeline)) {
      settle(false)
    }
  }

  return {
    scrolled: () => {
      if (!follow.measured) {
        return
      }

      if (follow.held) {
        follow.held = isNearTimelineEnd(timeline)
        follow.top = timeline.scrollTop

        return
      }

      settle(followsTimeline(follow.following, follow.top, timeline))
    },
    released: () => {
      follow.held = true

      settle(false)
    },
    resized: () => {
      const turn = latest.turn()

      if (follow.measured && turn === follow.turn) {
        grew()

        return
      }

      follow.measured = true
      follow.turn = turn

      settle(isNearTimelineEnd(timeline))
    },
    jumped: (behavior: ScrollBehavior) => {
      follow.following = true
      follow.held = false
      follow.missed = false

      timeline.scrollTo({ top: timeline.scrollHeight, behavior })
    },
    progressed: () => {
      if (follow.measured && !follow.following && !follow.missed) {
        follow.missed = true

        report('Missed')
      }
    },
  }
}
