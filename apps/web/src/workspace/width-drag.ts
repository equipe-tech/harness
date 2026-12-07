import { Schema } from 'effect'

export const WidthDrag = Schema.Struct({ x: Schema.Number, width: Schema.Number })

export type WidthLimits = { readonly min: number; readonly max: number; readonly step: number }

export const clampWidth = ({ min, max }: WidthLimits, width: number) =>
  Math.round(Math.min(max, Math.max(min, width)))
