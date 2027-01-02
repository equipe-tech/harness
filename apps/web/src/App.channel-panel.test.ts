import { test } from 'bun:test'

import type { BoardChannel } from '@harness/contracts/board-view'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { apiMember, openPage, releaseRoom, roomId } from './room-posts.fixture.ts'
import { openedBoard, releaseBoard } from './workspace/board-page.fixture.ts'
import type { WatchedBoard } from './workspace/services/BoardWatch.ts'
import { openedChannel, openedRoom } from './workspace/worker-panel.ts'

const web = ThreadId.make('web')
const other = ThreadId.make('other')
const done = { ...apiMember, status: 'Done' as const }
const outside = { ...done, id: other, title: 'Other', group: { id: 'test', name: 'Test' } }

const team = (
  attention: BoardChannel['attention'],
  threads: ReadonlyArray<ThreadSummary> = [done, { ...done, id: web, title: 'Web' }, outside],
): Workspace => ({
  preview: false,
  rooms: [{ ...releaseRoom, board: { ...releaseBoard, attention } }],
  threads,
})

const shown = (workspace: Workspace, selected = apiMember.id) => {
  const thread = workspace.threads.find(({ id }) => id === selected) ?? apiMember
  const open = workspace.rooms?.[0]?.board ? openedChannel : openedRoom

  return HtmlScene.start(AppNoDeps, { selected }).given(
    (model) => ({ ...model, workerPanel: open(model.workerPanel, releaseRoom) }),
    {
      workspace,
      thread: threadDetail(thread),
      room: openPage({ room: roomId, posts: [], total: 0, hasOlder: false }),
    },
  )
}

const attention = HtmlLocator.role('list', { name: 'Needs your attention' })
const panel = HtmlLocator.role('complementary', { name: 'Room' })
const views = HtmlLocator.role('navigation', { name: 'Room views' })

test('a thread outside the group gets Room and Board, and a member gets both beside its own tabs', () => {
  shown(team([]), other)
    .expect(views)
    .toHaveText('RoomBoard')
    .expect(button('Overview'))
    .toBeAbsent()
    .expect(button('Board'))
    .toHaveAttribute('aria-pressed', 'false')

  shown(team([]))
    .expect(views)
    .toBeAbsent()
    .expect(button('Overview'))
    .toExist()
    .expect(button('Room'))
    .toHaveAttribute('aria-pressed', 'true')
    .expect(button('Board'))
    .toExist()
})

test('an ordinary group has no Board, no tabs outside it and its usual summary', () => {
  const plain = { ...team([]), rooms: [releaseRoom] }

  shown(plain, other)
    .expect(views)
    .toBeAbsent()
    .expect(button('Board'))
    .toBeAbsent()
    .expect(panel)
    .toHaveText(/All 2 done/u)

  shown(plain).expect(button('Board')).toBeAbsent().expect(attention).toBeAbsent()
})

test('a finished team with open reasons never reads as all done', () => {
  const stopped = { thread: apiMember.id, reason: 'Stopped' as const }

  shown(team([]))
    .expect(panel)
    .toHaveText(/Members: 2 done/u)
    .expect(attention)
    .toBeAbsent()

  shown(team([stopped]))
    .expect(panel)
    .toHaveText(/Members: 2 done/u)
    .expect(attention)
    .toHaveText('API stopped before it finished a task.Open API')
})

test('without members each tab names what comes back', () => {
  const empty = team([], [{ ...done, archivedAt: 1 }, outside])
  const emptyRoom = { ...empty, rooms: [releaseRoom] }

  shown(emptyRoom, other)
    .expect(HtmlLocator.role('complementary', { name: 'Room' }))
    .toHaveText(/Unarchive a thread in this group to open the room/u)

  const thread = threadDetail(outside)

  HtmlScene.start(AppNoDeps, { selected: other })
    .given(
      (model) => ({
        ...model,
        workerPanel: openedChannel(model.workerPanel, releaseRoom, 'Board'),
      }),
      { workspace: emptyRoom, thread },
    )
    .expect(HtmlLocator.role('complementary', { name: 'Board' }))
    .toHaveText(/Unarchive a thread in this group to open the board/u)
})

test('the Room names each stopped owner once, and the Board leaves them to its tasks', () => {
  const reasons = team([
    { reason: 'Reviewer' },
    { thread: web, reason: 'Stopped' },
    { thread: ThreadId.make('deleted'), reason: 'Stopped' },
    { thread: ThreadId.make('gone'), reason: 'Stopped' },
  ])

  const reviewer = 'The result has no reviewer. Ask a member to review it.'

  shown(reasons)
    .expect(attention)
    .toHaveText(
      [
        reviewer,
        'Web stopped before it finished a task.Open Web',
        'A task stopped and its owner left. Ask a member to take over.',
      ].join(''),
    )

  onBoard(openedBoard(), reasons).expect(attention).toHaveText(reviewer)
})

test('a reason of a thread that just left offers no way into it', () => {
  const gone = { ...done, id: web, title: 'Web', archivedAt: 1 }

  shown(team([{ thread: web, reason: 'Stopped' }], [done, gone, outside]))
    .expect(attention)
    .toHaveText('A task stopped and its owner left. Ask a member to take over.')
    .expect(button('Open Web'))
    .toBeAbsent()
})

test('the header button of a member is there only while its channel is closed', () => {
  const thread = threadDetail(done)

  const closed = HtmlScene.start(AppNoDeps, { selected: thread.id }).given((model) => model, {
    workspace: team([]),
    thread,
  })

  closed.expect(button('Open room')).toExist()

  shown(team([])).expect(button('Open room')).toBeAbsent()
})

const reader = { ...releaseRoom, room: releaseBoard.room, member: releaseBoard.member }
const boardPanel = HtmlLocator.role('complementary', { name: 'Board' })
const unreviewed = team([{ reason: 'Reviewer' }])

const onBoard = (page: WatchedBoard, workspace = unreviewed) => {
  const thread = threadDetail(done)

  return HtmlScene.start(AppNoDeps, { selected: thread.id }).given(
    (model) => ({ ...model, workerPanel: openedChannel(model.workerPanel, releaseRoom, 'Board') }),
    { workspace, thread, board: { target: reader, page } },
  )
}

test('the Board names the group and its reasons above the tasks, without a Room composer', () => {
  onBoard(openedBoard())
    .expect(boardPanel)
    .toHaveText(/Release.*2 done.*The result has no reviewer.*Port the parser/su)
    .expect(HtmlLocator.role('textbox', { name: 'Room post' }))
    .toBeAbsent()
})

test('a lost connection says so and keeps the tasks', () => {
  onBoard({ ...openedBoard(), reconnecting: true })
    .expect(boardPanel)
    .toHaveText(/2 done · Reconnecting….*Port the parser/su)
})

test('Stop team waits while the header says that the Board reconnects', () => {
  const working = team([], [{ ...done, status: 'Running' }])
  const stop = button('Stop team')

  onBoard({ ...openedBoard(), reconnecting: true }, working)
    .expect(boardPanel)
    .toHaveText(/Reconnecting…/u)
    .expect(stop)
    .toBeDisabled()
    .loaded('board', { target: reader, page: openedBoard() })
    .expect(stop)
    .toBeEnabled()
})

test('an ended Board keeps its reasons and never claims that access was lost', () => {
  onBoard({ _tag: 'Off' })
    .expect(boardPanel)
    .toHaveText(/The result has no reviewer.*The board is not loaded/su)
    .expect(HtmlLocator.role('alert'))
    .toBeAbsent()
    .expect(button('Load again'))
    .toExist()
})

test('a channel that stops being offered keeps both tabs and shows no old tasks', () => {
  onBoard(openedBoard())
    .loaded('workspace', { ...unreviewed, rooms: [releaseRoom] })
    .expect(boardPanel)
    .toHaveText(/This group has no board right now/u)
    .expect(HtmlLocator.role('button', { name: /Port the parser/u }))
    .toBeAbsent()
    .expect(button('Room'))
    .toExist()
    .expect(button('Board'))
    .toHaveAttribute('aria-pressed', 'true')
})
