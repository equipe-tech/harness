import { workerActions } from '../../app-activity.ts'
import { watchedBoard } from '../../app-room-queries.ts'
import type { RoomPart, RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { KeepBoardPlace } from '../board-place.ts'
import { boardState } from '../board-state.ts'
import type { BoardView } from '../board-state.ts'
import { isReconnecting } from '../workspace-connection.ts'
import { boardBody } from './BoardBody.ts'
import {
  channelAttention,
  runningCommands,
  teamStopButton,
  teamStopStatus,
} from './ChannelHeader.ts'
import { panelFrame } from './PanelFrame.ts'
import { roomGlance } from './RoomMembers.ts'
import { channelTitle, missingGroup } from './RoomPanel.ts'

const boardView = ({
  key,
  workspace,
  members,
  state,
  queries,
}: RoomView): BoardView | undefined => {
  const wanted = watchedBoard({ model: state, queries })

  if (!wanted) {
    return undefined
  }

  const { rooms, workerPanel, selected } = state
  const scope = { key, room: wanted.room }

  return {
    scope,
    state: boardState(wanted, queries.board),
    choice: rooms.board,
    members,
    threads: workspace.threads,
    selected,
    focusedRow: workerPanel.focusedRow,
  }
}

const boardContent = (h: H, view: RoomView, title: RoomPart): RoomPart => {
  const { key, members, queries } = view

  const content = h.div
    .key(`board:${key}`)
    .class('channel-board')
    .attr('tabindex', '-1')
    .onMount(KeepBoardPlace({}))

  if (members.length === 0 && !isReconnecting(queries.workspace)) {
    return content.children(missingGroup(h, view))
  }

  const board = boardView(view)

  const reconnecting =
    view.reconnecting || (board?.state._tag === 'Opened' && board.state.page.reconnecting === true)

  const shown = { ...view, reconnecting }

  return content.children(
    h.header
      .class('room-header')
      .children(
        h.div.class('room-headline').children(title, teamStopButton(h, shown)),
        roomGlance(h, shown),
        teamStopStatus(h, shown),
        runningCommands(h, view),
        channelAttention(h, view),
      ),
    board
      ? boardBody(h, board)
      : h.p.class('room-message').children('This group has no board right now.'),
  )
}

export const boardPanel = (h: H, view: RoomView, tabs: RoomPart): RoomPart => {
  const title = channelTitle(h, view)

  return panelFrame(
    h,
    { panel: view.state.workerPanel },
    workerActions,
    'Board',
    tabs ?? title,
    boardContent(h, view, tabs ? title : undefined),
  )
}
