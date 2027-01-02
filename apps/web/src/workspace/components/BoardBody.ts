import { buttonClass } from '#components/Button'

import type { RoomPart } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { boardPeople } from '../board-rows.ts'
import type { BoardView } from '../board-state.ts'
import { roomChangeFailureText } from '../room-failure.ts'
import { boardGuarantee } from './BoardGuarantee.ts'
import { boardTasks } from './BoardTasks.ts'

const ended = (h: H, { scope }: BoardView, text: string | undefined, label?: string) => {
  const id = h.id('board-ended')

  return h.div
    .key('ended')
    .class('board-ended')
    .children(
      h.p.attrs({ id, role: label === 'Load again' ? undefined : 'alert' }).children(text),
      label &&
        h.button
          .class(buttonClass({ variant: 'secondary', size: 'xs' }))
          .attrs({ type: 'button', 'data-place': label, 'aria-describedby': id })
          .on('click', AppMessage.RetriedBoard(scope))
          .children(label),
    )
}

export const boardBody = (h: H, view: BoardView): RoomPart => {
  const { state, members, threads, selected } = view
  const body = h.div.class('board').attr('data-state', state._tag)

  switch (state._tag) {
    case 'Loading':
      return body.children(
        h.div
          .key('loading')
          .class('room-loading board-loading')
          .attrs({ role: 'progressbar', 'aria-label': 'Loading the board' }),
      )
    case 'Empty':
      return body
    case 'Closed':
      return body.children(ended(h, view, 'The board is not loaded.', 'Load again'))
    case 'Failed':
      return body.children(
        state.reason === 'ServerOutdated'
          ? ended(h, view, roomChangeFailureText('ServerOutdated'))
          : ended(h, view, 'The board could not be opened.', 'Try again'),
      )
    case 'Opened': {
      const people = boardPeople(members)(threads)
      const { guarantee } = state.page

      return body.children(
        boardTasks(h, view, state.page, people),
        guarantee && h.lazy(boardGuarantee, guarantee, people, selected),
      )
    }
  }
}
