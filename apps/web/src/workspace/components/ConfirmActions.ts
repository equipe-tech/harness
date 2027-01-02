import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import type { DialogParts } from '#components/DialogFrame'

import type { H } from '../../app-sheet.ts'
import type { AppMessage } from '../../app-state.ts'

type Confirmation = {
  readonly label: string
  readonly confirmed: typeof AppMessage.Type | undefined
  readonly sending: boolean
  readonly offline: boolean
  readonly disabled: boolean
  readonly variant?: 'destructive' | 'primary'
}

export const confirmActions = (
  h: H,
  dialog: DialogParts,
  { label, confirmed, sending, offline, disabled, variant = 'destructive' }: Confirmation,
) => {
  const held = disabled || sending || offline

  return h.div.class('dialog-actions').children(
    dialog
      .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
      .disabled(sending)
      .children('Cancel'),
    h.button
      .class(buttonClass({ variant }), 'room-action')
      .attrs({
        type: 'button',
        'aria-busy': `${sending}`,
        'aria-disabled': `${held}`,
        ...describedHint(offline ? 'Waiting for the connection' : undefined),
      })
      .on('click', () => (held ? undefined : confirmed))
      .children(label),
  )
}
