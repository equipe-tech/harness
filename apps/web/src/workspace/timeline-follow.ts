import { followsTimeline, isNearTimelineEnd, keepsLatestPrompt } from './timeline-scroll.ts'

export type FollowChange = 'Paused' | 'Resumed' | 'Missed'

export const releaseFollowEvent = 'harness:release-follow'
export const anchorFollowEvent = 'harness:anchor-follow'

export const releaseFollow = (timeline: EventTarget) => {
  timeline.dispatchEvent(new Event(releaseFollowEvent))
}

export const anchorFollow = (timeline: EventTarget) => {
  timeline.dispatchEvent(new Event(anchorFollowEvent))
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
  hold: 'None' | 'AtEnd' | 'Away'
  jump: ScrollBehavior | undefined
  missed: boolean
  top: number
  turn: string | undefined
}

export const followTimeline = (
  timeline: TimelineViewport,
  latest: LatestTurn,
  report: (change: FollowChange) => void,
  toEnd: (smooth: boolean) => void = () => {
    timeline.scrollTop = timeline.scrollHeight
  },
) => {
  const follow: Follow = {
    measured: false,
    following: true,
    hold: 'None',
    jump: undefined,
    missed: false,
    top: 0,
    turn: undefined,
  }

  const settle = (following: boolean) => {
    follow.top = timeline.scrollTop

    if (follow.following !== following) {
      follow.following = following
      follow.jump = undefined
      follow.missed = false

      if (following) {
        follow.hold = 'None'
      }

      report(following ? 'Resumed' : 'Paused')
    }
  }

  const release = (hold: Follow['hold']) => {
    follow.hold = hold
    follow.jump = undefined

    settle(false)
  }

  const grew = (smooth: boolean) => {
    if (!follow.following) {
      if (follow.hold === 'None' && isNearTimelineEnd(timeline)) {
        settle(true)
      } else if (follow.jump !== undefined) {
        timeline.scrollTo({ top: timeline.scrollHeight, behavior: follow.jump })
      }

      return
    }

    if (!keepsLatestPrompt(timeline, latest.top())) {
      toEnd(smooth)
    } else if (!isNearTimelineEnd(timeline)) {
      settle(false)
    }
  }

  const trackJump = () => {
    if (isNearTimelineEnd(timeline)) {
      settle(true)

      return
    }

    if (timeline.scrollTop < follow.top) {
      follow.jump = undefined
    }

    follow.top = timeline.scrollTop
  }

  return {
    scrolled: () => {
      if (!follow.measured) {
        return
      }

      if (follow.jump !== undefined) {
        trackJump()

        return
      }

      if (follow.hold !== 'None') {
        const near = isNearTimelineEnd(timeline)
        const returned = follow.hold === 'Away' && near && timeline.scrollTop > follow.top

        if (!returned) {
          follow.hold = near ? follow.hold : 'None'
          follow.top = timeline.scrollTop

          return
        }

        follow.hold = 'None'
      }

      settle(followsTimeline(follow.following, follow.top, timeline))
    },
    released: () => {
      release(isNearTimelineEnd(timeline) ? 'AtEnd' : 'Away')
    },
    anchored: () => {
      release('None')
    },
    resized: (smooth = false) => {
      const turn = latest.turn()

      if (follow.measured && turn === follow.turn) {
        grew(smooth)

        return
      }

      follow.measured = true
      follow.turn = turn

      settle(isNearTimelineEnd(timeline))
    },
    jumped: (behavior: ScrollBehavior) => {
      follow.hold = 'None'
      follow.jump = follow.following ? undefined : behavior
      follow.top = timeline.scrollTop

      timeline.scrollTo({ top: timeline.scrollHeight, behavior })

      if (isNearTimelineEnd(timeline)) {
        settle(true)
      }
    },
    progressed: () => {
      if (follow.measured && !follow.following && !follow.missed) {
        follow.missed = true

        report('Missed')
      }
    },
  }
}
