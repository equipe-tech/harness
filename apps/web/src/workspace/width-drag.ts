import { Schema } from 'effect'

export const WidthDrag = Schema.Struct({
  x: Schema.Number,
  width: Schema.Number,
  pointer: Schema.Number,
})

export const ownsDrag = (resize: { readonly pointer: number } | null, pointer: number) =>
  resize !== null && resize.pointer === pointer

export type WidthLimits = { readonly min: number; readonly max: number; readonly step: number }

export const clampWidth = ({ min, max }: WidthLimits, width: number) =>
  Math.round(Math.min(max, Math.max(min, width)))
