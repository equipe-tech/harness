import { Schema } from 'effect'

import { createCanvas } from './image-canvas.ts'
import { MarkupBounds, MarkupPoint } from './markup-stroke.ts'
import type { MarkupSize } from './markup-stroke.ts'
import { textDirection } from './text-direction.ts'

export const labelFamily = 'system-ui, sans-serif'
export const labelWeight = 600

export const MarkupLabel = Schema.Struct({
  ...MarkupPoint.fields,
  text: Schema.String,
  size: Schema.Number,
  color: Schema.String,
  bounds: MarkupBounds,
})

export type MarkupLabel = typeof MarkupLabel.Type

export const LabelAnchor = Schema.Struct({
  ...MarkupPoint.fields,
  size: Schema.Number,
  color: Schema.String,
})

type LabelAnchor = typeof LabelAnchor.Type

export const labelOutline = (color: string) =>
  color === '#000000' ? 'rgba(255,255,255,0.85)' : 'rgba(0,0,0,0.6)'

export const labelOutlineWidth = (size: number) => size / 7

export const labelFont = (size: number) => `${labelWeight} ${size}px ${labelFamily}`

export const labelDirection = (text: string) => textDirection(text) ?? 'ltr'

export const placedLabel = (
  anchor: LabelAnchor,
  written: string,
  image: MarkupSize,
): MarkupLabel | null => {
  const text = written.trim()
  const context = text === '' ? undefined : createCanvas(1, 1)?.context

  if (context === undefined) {
    return null
  }

  context.direction = labelDirection(text)

  context.textAlign = 'left'

  const extent = (size: number, pad: number) => {
    context.font = labelFont(size)

    const metrics = context.measureText(text)

    return {
      left: metrics.actualBoundingBoxLeft + pad,
      right: metrics.actualBoundingBoxRight + pad,
      top: metrics.actualBoundingBoxAscent + pad,
      bottom: metrics.actualBoundingBoxDescent + pad,
    }
  }

  const full = extent(anchor.size, labelOutlineWidth(anchor.size) / 2 + 1)

  const scale = Math.min(
    1,
    image.width / (full.left + full.right),
    image.height / (full.top + full.bottom),
  )

  const size = anchor.size * scale
  const { left, right, top, bottom } = extent(size, labelOutlineWidth(size) / 2)
  const x = Math.max(left, Math.min(anchor.x, image.width - right))
  const y = Math.max(top, Math.min(anchor.y + top, image.height - bottom))

  return {
    x,
    y,
    text,
    size,
    color: anchor.color,
    bounds: { x: x - left, y: y - top, width: left + right, height: top + bottom },
  }
}
