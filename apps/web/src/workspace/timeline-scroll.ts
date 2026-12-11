export const turnScrollTop = ({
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
