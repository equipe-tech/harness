import type { GroupLook } from '@harness/contracts/coordination'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { shownLook } from '../group-looks.ts'

export const groupMark = <M>(h: Html.H<M>, look: GroupLook | null) => {
  const { glyph, color } = shownLook(look)

  return icon(h, glyph)
    .class('group-mark')
    .attr('data-group-color', color ?? undefined)
}
