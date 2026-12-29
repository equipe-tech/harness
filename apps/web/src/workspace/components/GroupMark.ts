import type { GroupLook } from '@harness/contracts/coordination'
import type { Html } from 'effect/ui/html'

import { icon, iconElement } from '#components/Icon'

import { shownLook } from '../group-looks.ts'

export const groupMark = <M>(h: Html.H<M>, look: GroupLook | null) => {
  const { glyph, color } = shownLook(look)

  return icon(h, glyph)
    .class('group-mark')
    .attr('data-group-color', color ?? undefined)
}

export const groupMarkElement = (document: Document, look: GroupLook | null) => {
  const { glyph, color } = shownLook(look)
  const mark = iconElement(document, glyph, 'icon group-mark')

  if (color) {
    mark.setAttribute('data-group-color', color)
  }

  return mark
}
