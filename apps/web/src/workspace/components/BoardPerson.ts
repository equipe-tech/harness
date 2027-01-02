import type { ThreadId } from '@harness/contracts/ids'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { BoardPeople } from '../board-rows.ts'

export const boardPerson = (
  h: H,
  place: string,
  id: ThreadId,
  { members, threads }: BoardPeople,
  selected: ThreadId | null,
) => {
  const member = members.get(id)

  if (member === undefined) {
    const title = threads.get(id) ?? 'Former member'

    return h.span.class('board-person truncate').attr('title', title).children(title)
  }

  return h.button
    .class('board-person')
    .attrs({
      type: 'button',
      'data-place': place,
      'aria-label': `Open ${member}`,
      'aria-current': id === selected ? 'true' : undefined,
    })
    .on('click', AppMessage.PickedThread({ id }))
    .children(h.span.class('truncate').attr('title', member).children(member))
}
