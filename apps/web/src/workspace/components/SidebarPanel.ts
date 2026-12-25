import { buttonClass } from '#components/Button'

import type { H } from '../../app-sheet.ts'
import type { AppMessage } from '../../app-state.ts'

type ButtonState = {
  readonly variant?: 'primary' | 'secondary' | 'ghost'
  readonly disabled?: boolean
}

export const panelButton = (
  h: H,
  label: string,
  message: typeof AppMessage.Type,
  { variant = 'ghost', disabled = false }: ButtonState = {},
) =>
  h.button
    .class(buttonClass({ variant, size: 'xs' }))
    .attr('type', 'button')
    .disabled(disabled)
    .on('click', message)
    .children(label)

type PanelPage = {
  readonly first: number
  readonly size: number
  readonly total: number
}

export const panelPager = (
  h: H,
  { first, size, total }: PanelPage,
  turned: (first: number) => typeof AppMessage.Type,
) => {
  const next = first + size

  return h.div
    .class('panel-pager')
    .children(
      panelButton(h, 'Previous', turned(Math.max(0, first - size)), { disabled: first === 0 }),
      h.span.children(`${first + 1}-${Math.min(next, total)} of ${total}`),
      panelButton(h, 'Next', turned(next), { disabled: next >= total }),
    )
}
