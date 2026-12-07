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

export const isAtTimelineEnd = ({
  scrollHeight,
  scrollTop,
  clientHeight,
}: {
  readonly scrollHeight: number
  readonly scrollTop: number
  readonly clientHeight: number
}) => scrollHeight - scrollTop - clientHeight < 1
