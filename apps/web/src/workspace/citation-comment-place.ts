import { Positioning } from 'effect/ui/kit'

import type { Box } from './selection-placement.ts'

type Size = { readonly width: number; readonly height: number }

type Point = { readonly x: number; readonly y: number }

type CommentPlacement = {
  readonly attached: 'Passage' | 'Click' | 'Pencil'
  readonly anchor: Box
  readonly quote: Box | undefined
  readonly timeline: Box | undefined
  readonly save: Point | undefined
  readonly popup: Size
  readonly view: Size
}

type Align = 'start' | 'end'

const gap = 4
const collisionRoom = gap + 6
const windowPadding = 5
const sideMargin = 8

const roomFor = (quote: Box, { popup, view }: CommentPlacement) =>
  Math.max(quote.top, view.height - quote.bottom) >= popup.height + collisionRoom

const abovePencil = (
  quote: Box,
  { anchor, timeline, popup, view }: CommentPlacement,
  align: Align,
) => {
  if (timeline === undefined) {
    return gap
  }

  const right =
    align === 'start'
      ? Math.min(anchor.left + popup.width, view.width - windowPadding)
      : Math.max(anchor.right, popup.width + windowPadding)

  const clearsRows =
    quote.bottom <= Math.max(timeline.top, anchor.top - popup.height - gap) ||
    quote.top >= Math.min(timeline.bottom, anchor.top - gap)

  if (clearsRows || quote.left >= right || quote.right <= right - popup.width) {
    return gap
  }

  return quote.top >= popup.height + collisionRoom
    ? anchor.top - quote.top + gap
    : anchor.top - quote.bottom - popup.height - gap
}

const underPointer = (quote: Box, save: Point, { anchor, popup, view }: CommentPlacement) => {
  const clearance = anchor.top - quote.top + gap
  const right = anchor.right + save.x
  const left = right - popup.width
  const shifts = right > view.width - sideMargin || left < sideMargin
  const top = anchor.top + save.y - popup.height

  const clear = quote.right + gap <= left || quote.left >= right + gap || quote.bottom + gap <= top

  return !shifts && clear ? -save.y : Math.max(shifts ? gap : -save.y, clearance)
}

const offsets = (placement: CommentPlacement, align: Align) => {
  const { attached, anchor, quote, save } = placement

  if (quote === undefined || !roomFor(quote, placement)) {
    return { above: gap, below: gap }
  }

  if (attached === 'Pencil') {
    return { above: abovePencil(quote, placement, align), below: gap }
  }

  return {
    above:
      attached === 'Click' && save
        ? underPointer(quote, save, placement)
        : Math.max(gap, anchor.top - quote.top + gap),
    below: Math.max(gap, quote.bottom - anchor.bottom + gap),
  }
}

const placed = (placement: CommentPlacement, align: Align) => {
  const { attached, anchor, save, popup, view } = placement
  const { above, below } = offsets(placement, align)
  const top = anchor.top - above + gap
  const boundary = { x: 0, y: 0, ...view }

  return Positioning.place({
    anchor: {
      x: anchor.left,
      y: top,
      width: anchor.right - anchor.left,
      height: anchor.bottom + below - gap - top,
    },
    popup,
    arrow: null,
    boundary,
    anchorClip: boundary,
    rtl: false,
    options: Positioning.resolveOptions(
      {
        align: 'end',
        sideOffset: gap,
        alignOffset: attached === 'Click' ? -(save?.x ?? 0) : 0,
        collisionPadding: windowPadding,
      },
      { side: attached === 'Passage' ? 'bottom' : 'top' },
    ),
  })
}

export const commentPlace = (placement: CommentPlacement) => {
  const first = placed(placement, 'end')

  const { x, y, side, availableHeight } =
    first.align === 'start' ? placed(placement, 'start') : first

  const maxHeight = Math.max(0, availableHeight)
  const cut = Math.max(0, placement.popup.height - maxHeight)

  return { left: x, top: side === 'top' ? y + cut : y, maxHeight }
}
