import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { LabelAnchor, MarkupLabel, placedLabel } from './markup-label.ts'
import { MarkupBounds, MarkupSize } from './markup-stroke.ts'
import type { MarkupPoint } from './markup-stroke.ts'

export const MarkupTool = Schema.Literals(['Draw', 'Arrow', 'Text', 'Erase'])

export type MarkupTool = typeof MarkupTool.Type

export const markupColors = {
  Red: '#ef4444',
  Orange: '#f59e0b',
  Green: '#22c55e',
  White: '#ffffff',
  Black: '#000000',
} as const

export const MarkupColor = Schema.Literals(['Red', 'Orange', 'Green', 'White', 'Black'])

export type MarkupColor = typeof MarkupColor.Type

const line = { color: Schema.String, width: Schema.Number, path: Schema.String }

const freehand = { ...line, bounds: MarkupBounds }

export const MarkupStroke = UiSchema.TaggedEnum({
  Draw: freehand,
  Arrow: line,
})

export type MarkupStroke = typeof MarkupStroke.Type

const id = Schema.Natural

export const Mark = UiSchema.TaggedEnum({
  Draw: { id, ...freehand },
  Arrow: { id, ...line },
  Text: { id, ...MarkupLabel.fields },
})

export type Mark = typeof Mark.Type

const LabelDraft = Schema.Struct({
  anchor: LabelAnchor,
  text: Schema.String,
  placed: Schema.NullOr(MarkupLabel),
})

export const Drawing = Schema.Struct({
  file: Schema.instanceOf(File),
  size: Schema.NullOr(MarkupSize),
  tool: MarkupTool,
  color: MarkupColor,
  marks: Schema.Array(Mark),
  history: Schema.Array(Schema.Array(Mark)),
  label: Schema.NullOr(LabelDraft),
  labels: Schema.Natural,
  next: Schema.Natural,
  stroking: Schema.Boolean,
  save: Schema.NullOr(Schema.Natural),
  failed: Schema.Boolean,
})

export type Drawing = typeof Drawing.Type

export const startedDrawing = (file: File): Drawing => ({
  file,
  size: null,
  tool: 'Draw',
  color: 'Red',
  marks: [],
  history: [],
  label: null,
  labels: 0,
  next: 0,
  stroking: false,
  save: null,
  failed: false,
})

const committed = (drawing: Drawing, marks: ReadonlyArray<Mark>): Drawing => ({
  ...drawing,
  marks,
  history: [...drawing.history, drawing.marks],
})

const added = (drawing: Drawing, mark: Mark) =>
  committed({ ...drawing, next: drawing.next + 1 }, [...drawing.marks, mark])

export const finishedLabel = (drawing: Drawing): Drawing => {
  const placed = drawing.label?.placed ?? null
  const closed = drawing.label === null ? drawing : { ...drawing, label: null }

  return placed === null ? closed : added(closed, Mark.Text({ id: drawing.next, ...placed }))
}

export const pickedTool = (drawing: Drawing, tool: MarkupTool): Drawing => ({
  ...finishedLabel(drawing),
  tool,
})

export const pickedColor = (drawing: Drawing, color: MarkupColor): Drawing => {
  const { label, tool } = drawing
  const value = markupColors[color]

  return {
    ...drawing,
    color,
    tool: tool === 'Erase' ? 'Draw' : tool,
    label: label && {
      ...label,
      anchor: { ...label.anchor, color: value },
      placed: label.placed && { ...label.placed, color: value },
    },
  }
}

export const finishedStroke = (drawing: Drawing, stroke: MarkupStroke | null): Drawing => {
  const stopped = { ...drawing, stroking: false }

  return stroke === null ? stopped : added(stopped, { ...stroke, id: drawing.next })
}

const covers = (
  { x, y, width, height }: typeof MarkupBounds.Type,
  point: typeof MarkupPoint.Type,
) => point.x >= x && point.x <= x + width && point.y >= y && point.y <= y + height

export const erasedMark = (
  drawing: Drawing,
  point: typeof MarkupPoint.Type,
  arrow: number | null,
): Drawing => {
  const erased = drawing.marks.findLast((mark) =>
    arrow === null ? mark._tag !== 'Arrow' && covers(mark.bounds, point) : mark.id === arrow,
  )

  return erased === undefined
    ? drawing
    : committed(
        drawing,
        drawing.marks.filter((mark) => mark !== erased),
      )
}

const labelScreenSize = 20

export const openedLabel = (
  drawing: Drawing,
  { x, y }: typeof MarkupPoint.Type,
  scale: number,
): Drawing => {
  const finished = finishedLabel(drawing)
  const color = markupColors[drawing.color]

  return {
    ...finished,
    labels: finished.labels + 1,
    label: { anchor: { x, y, size: labelScreenSize * scale, color }, text: '', placed: null },
  }
}

export const editedLabel = (drawing: Drawing, text: string): Drawing => {
  const { label, size } = drawing

  return label === null || size === null
    ? drawing
    : { ...drawing, label: { ...label, text, placed: placedLabel(label.anchor, text, size) } }
}

export const undoneMarkup = (drawing: Drawing): Drawing => {
  const previous = drawing.history.at(-1)

  if (drawing.label !== null) {
    return { ...drawing, label: null }
  }

  return previous === undefined || drawing.save !== null
    ? drawing
    : { ...drawing, marks: previous, history: drawing.history.slice(0, -1) }
}
