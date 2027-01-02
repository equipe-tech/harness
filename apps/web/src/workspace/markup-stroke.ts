import { Schema } from 'effect'

const segmentsPerPath = 100

export const MarkupPoint = Schema.Struct({ x: Schema.Number, y: Schema.Number })

type MarkupPoint = typeof MarkupPoint.Type

export const MarkupBounds = Schema.Struct({
  ...MarkupPoint.fields,
  width: Schema.Number,
  height: Schema.Number,
})

type MarkupBounds = typeof MarkupBounds.Type

export const MarkupSize = Schema.Struct({ width: Schema.Number, height: Schema.Number })

export type MarkupSize = typeof MarkupSize.Type

type StrokeGeometry = {
  readonly start: MarkupPoint
  last: MarkupPoint
  count: number
  minX: number
  minY: number
  maxX: number
  maxY: number
  openPath: string
  openSegments: number
}

export const startStroke = (point: MarkupPoint): StrokeGeometry => ({
  start: point,
  last: point,
  count: 1,
  minX: point.x,
  minY: point.y,
  maxX: point.x,
  maxY: point.y,
  openPath: `M ${point.x} ${point.y}`,
  openSegments: 0,
})

const settleSegment = (geometry: StrokeGeometry, { x, y }: MarkupPoint) => {
  const { last } = geometry
  const middle = `${(last.x + x) / 2} ${(last.y + y) / 2}`

  geometry.openPath += ` Q ${last.x} ${last.y} ${middle}`

  geometry.openSegments += 1

  if (geometry.openSegments < segmentsPerPath) {
    return undefined
  }

  const closed = geometry.openPath

  geometry.openPath = `M ${middle}`

  geometry.openSegments = 0

  return closed
}

export const addStrokePoint = (geometry: StrokeGeometry, point: MarkupPoint) => {
  const closed = geometry.count > 1 ? settleSegment(geometry, point) : undefined

  geometry.last = point

  geometry.count += 1

  geometry.minX = Math.min(geometry.minX, point.x)

  geometry.minY = Math.min(geometry.minY, point.y)

  geometry.maxX = Math.max(geometry.maxX, point.x)

  geometry.maxY = Math.max(geometry.maxY, point.y)

  return closed
}

export const openStrokePath = ({ openPath, last }: StrokeGeometry) =>
  `${openPath} L ${last.x} ${last.y}`

export const strokeBounds = (geometry: StrokeGeometry, width: number): MarkupBounds => {
  const padding = width + 3
  const x = geometry.minX - padding
  const y = geometry.minY - padding

  return {
    x,
    y,
    width: geometry.maxX + padding - x,
    height: geometry.maxY + padding - y,
  }
}

const edgeShare = (from: number, distance: number, edge: number) =>
  distance === 0 ? 1 : ((distance > 0 ? edge : 0) - from) / distance

export const arrowPath = (
  from: MarkupPoint,
  to: MarkupPoint,
  width: number,
  image: MarkupSize,
): string | undefined => {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const share = Math.min(1, edgeShare(from.x, dx, image.width), edgeShare(from.y, dy, image.height))
  const length = Math.hypot(dx, dy) * share

  if (length < width) {
    return undefined
  }

  const tip = { x: from.x + dx * share, y: from.y + dy * share }
  const angle = Math.atan2(dy, dx)
  const head = Math.min(width * 4.5, length * 0.65)

  const headPoint = (turn: number) =>
    `${tip.x - head * Math.cos(angle + turn)} ${tip.y - head * Math.sin(angle + turn)}`

  return `M ${from.x} ${from.y} L ${tip.x} ${tip.y} M ${headPoint(-Math.PI / 7)} L ${tip.x} ${tip.y} L ${headPoint(Math.PI / 7)}`
}
