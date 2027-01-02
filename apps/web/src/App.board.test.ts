import { expect, test } from 'bun:test'

import { RoomId, ThreadId } from '@harness/contracts/ids'
import { RoomError } from '@harness/contracts/room'
import type { RoomSummary } from '@harness/contracts/room'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'
import { Story } from 'effect/ui/testing'

import { ReopenBoard } from './app-board.ts'
import { watchedBoard } from './app-room-queries.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { apiMember, releaseRoom, roomWorkspace } from './room-posts.fixture.ts'
import { boardTask, openedBoard, parserTask, releaseBoard } from './workspace/board-page.fixture.ts'
import { finishedList } from './workspace/board-rows.ts'
import { RoomOpener } from './workspace/components/RoomOpener.ts'
import { RoomHeading } from './workspace/components/RoomPanel.ts'
import { ReadFinishedTasks } from './workspace/room-commands.ts'
import { roomKey } from './workspace/room-panel.ts'
import { shownBoard, shownRoom } from './workspace/worker-panel.ts'

const plain = { project: '/work', group: 'test' }
const web = ThreadId.make('web')
const { room, member } = releaseBoard
const scope = { key: roomKey(releaseRoom), room }
const target = { ...releaseRoom, room, member }

const workspace: Workspace = {
  ...roomWorkspace,
  rooms: [{ ...releaseRoom, board: releaseBoard }, plain],
}

const story = () =>
  Story.start(AppNoDeps, { selected: apiMember.id }).given((model) => model, {
    workspace,
    thread: threadDetail(apiMember),
  })

const opens = (channel: RoomSummary, tab?: 'Room' | 'Board') =>
  AppMessage.OpenedRoom({ ...channel, from: 'Group', ...(tab && { tab }) })

const onBoard = () =>
  story()
    .send(opens(releaseRoom, 'Board'))
    .resolve(HtmlCommand.Focus, { found: true })
    .loaded('board', { target, page: openedBoard() })

type Shown = ReturnType<typeof onBoard>

const choose = (shown: Shown, message: typeof AppMessage.Type) =>
  shown.send(message).keepPending('board')

const parserRow = AppMessage.ToggledBoardTask({ ...scope, task: parserTask })

test('the Board is read only while its tab is on screen, with the exact reader', () => {
  expect(watchedBoard(story())).toBeUndefined()
  expect(watchedBoard(onBoard())).toEqual(target)

  for (const message of [
    opens(releaseRoom, 'Room'),
    AppMessage.OpenedWorkerOverview(),
    AppMessage.OpenedInbox(),
    AppMessage.OpenedSettings(),
    AppMessage.ClosedWorkerPanel(),
  ]) {
    expect(watchedBoard(onBoard().send(message))).toBeUndefined()
  }
})

test('a tab change in the same channel keeps the focus and where the channel was opened from', () => {
  const room = onBoard()
    .send(AppMessage.OpenedRoom({ ...releaseRoom, from: 'Thread', tab: 'Room' }))
    .expectNone()
    .keepPending('room')

  expect(shownRoom(room.model.workerPanel)).toEqual(releaseRoom)
  expect(room.model.rooms.origin?.from).toBe('Group')

  const reopened = room.send(AppMessage.OpenedRoom({ ...releaseRoom, from: 'Thread' }))

  expect(reopened.pending.at(-1)?.command.args).toEqual({ ref: RoomHeading })
  expect(reopened.model.rooms.origin?.from).toBe('Thread')
})

test('a visit to the Board keeps the open members of the Room', () => {
  const room = onBoard()
    .send(opens(releaseRoom, 'Room'))
    .keepPending('room')
    .send(AppMessage.ToggledRoomMembers())

  const { unfolded } = room.model.rooms
  const back = room.send(opens(releaseRoom, 'Board')).send(opens(releaseRoom, 'Room'))

  expect(unfolded).not.toBeNull()
  expect(back.model.rooms.unfolded).toBe(unfolded)
})

test('a group without a Board opens its Room and leaves the last tab alone', () => {
  const ordinary = onBoard()
    .send(opens(plain, 'Board'))
    .resolve(HtmlCommand.Focus, { found: true })
    .keepPending('room')

  expect(shownRoom(ordinary.model.workerPanel)).toEqual(plain)
  expect(watchedBoard(ordinary)).toBeUndefined()

  expect(shownBoard(ordinary.send(opens(releaseRoom)).model.workerPanel)).toEqual(releaseRoom)
})

test('the Board tab stays on a Board that stopped being offered, and Room takes the focus', () => {
  const lost = onBoard().loaded('workspace', { ...workspace, rooms: [releaseRoom] })
  const stayed = lost.send(opens(releaseRoom, 'Board')).expectNone()

  expect(shownBoard(stayed.model.workerPanel)).toEqual(releaseRoom)

  const left = stayed.send(opens(releaseRoom, 'Room'))

  expect(shownRoom(left.model.workerPanel)).toEqual(releaseRoom)
  expect(left.model.workerPanel.roomTab).toBe('Room')
  expect(left.pending.at(-1)?.command.args).toEqual({ ref: RoomHeading })
})

test('a member opened from the Board keeps the tab, or uncovers the thread on a narrow screen', () => {
  const pick = AppMessage.PickedThread({ id: web })
  const wide = onBoard().send(pick)

  const narrow = onBoard()
    .send(AppMessage.ChangedPanelOverlay({ overlaid: true }))
    .send(pick)

  expect(wide.model.selected).toBe(web)
  expect(watchedBoard(wide)).toEqual(target)
  expect(narrow.model.selected).toBe(web)
  expect(narrow.model.workerPanel.open).toBe(false)
})

test('closing the Board returns to the control that opened the channel', () => {
  const closed = onBoard().send(AppMessage.ClosedWorkerPanel())

  expect(closed.pending.at(-1)?.command.args).toEqual({ ref: RoomOpener })
})

test('a task opens in what the Board reads, and the same task closes it', () => {
  const row = choose(onBoard(), parserRow)

  expect(watchedBoard(row)).toEqual({ ...target, task: parserTask })
  expect(watchedBoard(row.send(parserRow))).toEqual(target)
})

const done = (name: string) => boardTask(name, { _tag: 'Completed', member: apiMember.id })
const finished = openedBoard({ finished: { tasks: [done('c'), done('b')], before: 2 } })
const older = AppMessage.RequestedOlderTasks({ ...scope, before: 2 })

const askedOlder = () =>
  choose(onBoard().loaded('board', { target, page: finished }), parserRow).send(older)

const shownFinished = ({ model }: Pick<Shown, 'model'>) => {
  const { tasks, before } = finishedList(finished.finished, model.rooms.board?.older ?? null)

  return [tasks.map(({ title }) => title).join(''), before]
}

test('older finished tasks join the list once, and a failure can be tried again', () => {
  const asked = askedOlder()

  expect(asked.pending.at(-1)?.command.args).toEqual({ ...target, before: 2 })

  const repeated = asked.keepPending(ReadFinishedTasks).send(older)

  expect(repeated.pending).toHaveLength(asked.pending.length)

  const loaded = asked.resolve(ReadFinishedTasks, { tasks: [done('a')] })

  expect(shownFinished(loaded)).toEqual(['cba', undefined])

  const failed = askedOlder().fail(ReadFinishedTasks, new RoomError({ reason: 'NotMember' }))

  expect(failed.model.rooms.board?.loading).toBe('Failed')
  expect(shownFinished(failed)).toEqual(['cb', 2])
  expect(failed.send(older).model.rooms.board?.loading).toBe('Loading')
})

const given = (board: typeof releaseBoard) =>
  choose(onBoard(), parserRow)
    .loaded('workspace', { ...workspace, rooms: [{ ...releaseRoom, board }] })
    .keepPending('board')

test('a choice stays with its own Room, and a new reader keeps it', () => {
  expect(watchedBoard(given({ ...releaseBoard, member: web }))).toEqual({
    ...target,
    member: web,
    task: parserTask,
  })

  const replaced = { ...releaseBoard, room: RoomId.make('replacement') }
  const late = given(replaced).send(parserRow)

  expect(watchedBoard(late)).toEqual({ ...target, room: replaced.room })
  expect(late.model.rooms.board?.task).toBe(parserTask)
})

test('only Try again reads an ended Board again', () => {
  const ended = onBoard()
    .loaded('board', { target, page: { _tag: 'Off' } })
    .expectNone()
    .send(AppMessage.RetriedBoard({ ...scope, room: RoomId.make('replacement') }))
    .expectNone()
    .send(AppMessage.RetriedBoard(scope))

  expect(ended.pending.at(-1)?.command.args).toEqual(target)

  ended
    .resolve(ReopenBoard, Component.noop)
    .loaded('board', { target, page: openedBoard() })
    .expectNone()
})
