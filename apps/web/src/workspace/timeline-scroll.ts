const turnScrollTop = ({
  scrollTop,
  timelineTop,
  turnTop,
  scrollMargin,
}: {
  readonly scrollTop: number
  readonly timelineTop: number
  readonly turnTop: number
  readonly scrollMargin: string
}) => scrollTop + turnTop - timelineTop - (Number.parseFloat(scrollMargin) || 0)

export const turnAnchor = (timeline: HTMLElement, turn: HTMLElement) =>
  turnScrollTop({
    scrollTop: timeline.scrollTop,
    timelineTop: timeline.getBoundingClientRect().top,
    turnTop: turn.getBoundingClientRect().top,
    scrollMargin: getComputedStyle(turn).scrollMarginBlockStart,
  })

export const turnScrollTarget = (timeline: HTMLElement, sequence: number) => {
  const turn =
    'querySelector' in timeline
      ? timeline.querySelector<HTMLElement>(`[data-turn="${sequence}"]`)
      : null

  return turn === null ? undefined : turnAnchor(timeline, turn)
}

type TimelineGeometry = {
  readonly scrollHeight: number
  readonly scrollTop: number
  readonly clientHeight: number
}

export const isAtTimelineEnd = (
  { scrollHeight, scrollTop, clientHeight }: TimelineGeometry,
  slack = 1,
) => scrollHeight - scrollTop - clientHeight < slack

const followSlack = 16

export const isNearTimelineEnd = (geometry: TimelineGeometry) =>
  isAtTimelineEnd(geometry, followSlack)

export const followsTimeline = (
  following: boolean,
  previousTop: number,
  geometry: TimelineGeometry,
) => isNearTimelineEnd(geometry) || (following && geometry.scrollTop >= previousTop)

export const keepsLatestPrompt = (
  { scrollHeight, scrollTop, clientHeight }: TimelineGeometry,
  latestTop: number,
) => scrollTop <= latestTop + 1 && scrollHeight - clientHeight > latestTop + 1
